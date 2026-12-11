/**
 * rm-87: Lead evals head-to-head vs Claude / Codex / Neon alone.
 *
 * Proves:
 *  1. Scripted/offline mode runs the exact same tasks across all 4 arms (lead, claude, codex, neon) with zero
 *     external provider or network calls, recording checks pass, review findings, API/subscription cost, and wall time.
 *  2. Results persist cleanly beside the DB (`saveCompareReport` / `loadCompareReports`, read-only safe when missing)
 *     and view cleanly via CLI `toolroll evals compare --json` and `toolroll evals compare --saved --json`.
 *  3. Real mode is strictly opt-in (`--real`) and refused without person credentials or under `TOOLROLL_LEAD_TOKEN`.
 *  4. `/settings/lead` renders the simple Head-to-head evals section (empty state and populated 4-arm comparison).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../test/fake-pid.js";
import { handoffBytes } from "../test/handoff-fixture.js";
import { stubReviewRemote } from "../test/review-remotes.js";
import { LeadPageView } from "./browser/views/settings-pages-view.js";
import type { LeadViewData } from "./browser/views/settings-types.js";
import { buildReviewOf, buildReviewPass } from "./build-review.js";
import type { Runner } from "./builder.js";
import type { BuildFinding } from "./contracts/review-findings.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { EVAL_GATE_ENV, evalGateSlots, evalGateSpendRefusal, openEvalGate, takeEvalDispatch } from "./eval-gate.js";
import { campaignSpending } from "./evals.js";
import { storeEvidence } from "./evidence.js";
import {
  COMPARE_ARMS,
  compareReportsPath,
  compareTaskDigest,
  compareTasks,
  compareViewDataOf,
  loadCompareReports,
  renderCompareReportLines,
  runLeadCompareEval,
  saveCompareReport,
  type CompareArmRunner,
  type LeadWorldDriver,
} from "./lead-compare-eval.js";
import { runOperate } from "./operate.js";
import { addApprover } from "./scope.js";
import { monthOf, spendItems } from "./spend.js";
import { openStore, recordRunBillingBasis, type Store } from "./store.js";
import { sealVerificationReceipt } from "./verification-evidence.js";

let dir: string;
let db: string;
let store: Store;
let token: string;
const now = () => new Date("2026-12-11T12:00:00.000Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-rm87-"));
  db = join(dir, "orders.db");
  store = openStore(db);
  const alex = addApprover(store, "alex", now());
  if (!alex.ok) throw new Error("approver");
  token = alex.token;
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("rm-87: Lead head-to-head compare eval suite", () => {
  test("scripted offline mode runs the same tasks through Lead, Claude, Codex and Neon recording quality, cost, and time", async () => {
    const tasks = compareTasks();
    expect(tasks.length).toBeGreaterThanOrEqual(3);

    const report = await runLeadCompareEval({ mode: "scripted", k: 2, now });
    expect(report.version).toBe(1);
    expect(report.mode).toBe("scripted");
    expect(report.arms).toEqual([...COMPARE_ARMS]);
    expect(report.tasks).toEqual(tasks.map(t => t.id));
    expect(report.trials).toHaveLength(tasks.length * COMPARE_ARMS.length * 2);

    for (const arm of COMPARE_ARMS) {
      const summary = report.summary[arm];
      expect(summary.arm).toBe(arm);
      expect(summary.runs).toBe(tasks.length * 2);
      expect(summary.checksPassRate).toBeGreaterThanOrEqual(0);
      expect(summary.checksPassRate).toBeLessThanOrEqual(1);
      expect(summary.medianWallMs).toBeGreaterThan(0);
      expect(summary.findings.total).toBe(summary.findings.high + summary.findings.medium + summary.findings.low);
    }
    // Lead orchestrating catches blockers via review loop so it ends with 0 remaining high findings and high check pass rate.
    expect(report.summary.lead.findings.high).toBe(0);
    expect(report.summary.lead.checksPassRate).toBe(1);
  });

  test("results save atomically and load cleanly read-only; CLI `evals compare --json` and `--saved --json` work offline", async () => {
    const file = compareReportsPath(db)!;
    expect(loadCompareReports(file)).toEqual([]);

    store.close();
    const lines: string[] = [];
    const code = await runOperate("evals", ["compare", "--k", "1", "--json"], line => lines.push(line), { databaseFile: db, now: now() });
    expect(code).toBe(0);
    const body = JSON.parse(lines.join("\n"));
    expect(body).toMatchObject({
      ok: true,
      command: "evals compare",
      mode: "scripted",
      savedPath: file,
      report: {
        mode: "scripted",
        arms: ["lead", "claude", "codex", "neon"],
      },
    });
    expect(body.report.summary.lead).toMatchObject({ arm: "lead", checksPassRate: 1 });

    // Saved results can be read back cleanly with --saved --json without re-running.
    const savedLines: string[] = [];
    const savedCode = await runOperate("evals", ["compare", "--saved", "--json"], line => savedLines.push(line), { databaseFile: db, now: now() });
    expect(savedCode).toBe(0);
    const savedBody = JSON.parse(savedLines.join("\n"));
    expect(savedBody).toMatchObject({
      ok: true,
      command: "evals compare",
      count: 1,
      latest: { id: body.report.id, mode: "scripted" },
    });

    store = openStore(db);
  });

  test("real mode is opt-in and refused without person credentials or under a lead token", async () => {
    store.close();
    const noAuthLines: string[] = [];
    const noAuthCode = await runOperate("evals", ["compare", "--real", "--json"], line => noAuthLines.push(line), { databaseFile: db, now: now() });
    expect(noAuthCode).not.toBe(0);
    expect(JSON.parse(noAuthLines.join("\n"))).toMatchObject({ ok: false });

    const prevLead = process.env["TOOLROLL_LEAD_TOKEN"];
    process.env["TOOLROLL_LEAD_TOKEN"] = "tok-lead";
    try {
      const leadLines: string[] = [];
      const leadCode = await runOperate(
        "evals",
        ["compare", "--real", "--as", "alex", "--token", token, "--json"],
        line => leadLines.push(line),
        { databaseFile: db, now: now() },
      );
      expect(leadCode).not.toBe(0);
      expect(JSON.parse(leadLines.join("\n"))).toMatchObject({ ok: false, reason: "person-only" });
    } finally {
      if (prevLead === undefined) delete process.env["TOOLROLL_LEAD_TOKEN"];
      else process.env["TOOLROLL_LEAD_TOKEN"] = prevLead;
      store = openStore(db);
    }
  });

  test("Settings → Lead renders the simple Head-to-head evals section (empty and populated)", async () => {
    const baseData: LeadViewData = {
      facts: { keyFacts: [], openrouterModels: null, liveModels: [], csrf: "c", returnTo: "/settings/lead" },
      current: null,
      signedIn: null,
      command: "claude login",
      words: null,
      subscription: true,
      models: [],
      modelLabels: [],
      keyWords: "",
      subagents: [],
      subagentMode: false,
      compareEval: null,
    };
    const emptyHtml = renderToStaticMarkup(createElement(LeadPageView, { data: baseData, said: null, problem: null }));
    expect(emptyHtml).toContain("Head-to-head evals");
    expect(emptyHtml).toContain("toolroll evals compare");

    const report = await runLeadCompareEval({ mode: "scripted", k: 1, now });
    const file = compareReportsPath(db)!;
    saveCompareReport(file, report);
    const loaded = loadCompareReports(file);
    const view = compareViewDataOf(loaded);
    expect(view).not.toBeNull();

    const populatedHtml = renderToStaticMarkup(createElement(LeadPageView, {
      data: { ...baseData, compareEval: view },
      said: null,
      problem: null,
    }));
    expect(populatedHtml).toContain("Head-to-head evals");
    expect(populatedHtml).toContain("Lead");
    expect(populatedHtml).toContain("Claude alone");
    expect(populatedHtml).toContain("Codex alone");
    expect(populatedHtml).toContain("Neon alone");
    expect(populatedHtml).toContain("Task breakdown");
  });

  test("B2: real mode refuses unauthenticated calls, blocks standalone --real script, and gates every trial on paid approval, budget, plan limits, and spend recording", async () => {
    // 1. Direct programmatic call without authorized eval campaign context fails closed without invoking runner.
    let called = 0;
    const countingRunner: CompareArmRunner = async ({ arm, billingByProvider }) => {
      called++;
      const provider = arm === "codex" ? "codex" : arm === "neon" ? "antigravity" : "claude";
      const isSub = billingByProvider?.get(provider) === "subscription";
      return {
        provider,
        model: "claude-sonnet-5-5",
        checksPassed: true,
        reviewFindings: { high: 0, medium: 0, low: 0, total: 0 },
        cost: isSub
          ? { apiMicrousd: 0, subscriptionMicrousd: 200_000, unknown: false }
          : { apiMicrousd: 500_000, subscriptionMicrousd: 0, unknown: false },
        wallMs: 50,
        dispatches: 1,
        why: null,
      };
    };
    await expect(runLeadCompareEval({ mode: "real", arms: ["claude"], cases: ["paginate-cursor"], runner: countingRunner, now })).rejects.toThrow(/authorized|person|password/i);
    expect(called).toBe(0);

    // 2. Standalone scripts/lead-compare-eval.mjs --real MUST refuse (exit non-zero, never bypass auth/spend gates).
    let scriptExit = 0;
    let scriptStderr = "";
    try {
      execFileSync(process.execPath, ["scripts/lead-compare-eval.mjs", "--real", "--arms", "claude", "--case", "paginate-cursor"], {
        cwd: process.cwd(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      scriptExit = e.status ?? 1;
      scriptStderr = String(e.stderr ?? "");
    }
    expect(scriptExit).not.toBe(0);
    expect(scriptStderr).toMatch(/toolroll evals compare --real/i);

    // 3. Wrong password is refused by admitEvalCampaign (0 invocations).
    await expect(runLeadCompareEval({
      mode: "real",
      arms: ["claude"],
      cases: ["paginate-cursor"],
      runner: countingRunner,
      now,
      real: { store, as: "alex", token: "wrong-password", paidApproved: true, version: "0.9.166", buildDigest: "b".repeat(64) },
    })).rejects.toThrow(/approver|password|person/i);
    expect(called).toBe(0);

    // 4. Paid API-key arm without paidApproved is blocked BEFORE invocation; subscription arm still runs.
    const unapproved = await runLeadCompareEval({
      mode: "real",
      arms: ["claude", "codex"],
      cases: ["paginate-cursor"],
      runner: countingRunner,
      now,
      real: {
        store,
        as: "alex",
        token,
        paidApproved: false,
        version: "0.9.166",
        buildDigest: "b".repeat(64),
        billingOf: p => (p === "claude" ? "subscription" : "api-key"),
      },
    });
    expect(called).toBe(1);
    const claudeTrial = unapproved.trials.find(t => t.arm === "claude")!;
    const codexTrial = unapproved.trials.find(t => t.arm === "codex")!;
    expect(claudeTrial.outcome).toBe("pass");
    expect(codexTrial.outcome).toBe("error");
    expect(codexTrial.dispatches).toBe(0);
    expect(codexTrial.why).toMatch(/allow-paid|paid/i);

    // 5. Subscription plan limit reached blocks trial BEFORE invocation.
    store.recordProviderLimits({
      provider: "claude",
      plan: null,
      windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: new Date(now().getTime() + 3_600_000).toISOString(), reached: true }],
    }, now());
    called = 0;
    const planBlocked = await runLeadCompareEval({
      mode: "real",
      arms: ["claude"],
      cases: ["paginate-cursor"],
      runner: countingRunner,
      now,
      real: {
        store,
        as: "alex",
        token,
        paidApproved: false,
        version: "0.9.166",
        buildDigest: "b".repeat(64),
        billingOf: () => "subscription",
      },
    });
    expect(called).toBe(0);
    expect(planBlocked.trials[0]!.outcome).toBe("error");
    expect(planBlocked.trials[0]!.why).toMatch(/plan limit/i);

    // 6. Paid approval + hard-stop budget: Trial 1 runs and records actual $0.50 spend into eval_attempt + eval_invocation + spendItems;
    //    Trial 2 is blocked BEFORE invocation because the $0.40 monthly budget is now exhausted!
    store.setBudget({ scope: "installation", key: "*", limitMicrousd: 400_000, hardStop: true }, "alex", now());
    called = 0;
    const budgetReport = await runLeadCompareEval({
      mode: "real",
      arms: ["claude"],
      cases: ["paginate-cursor", "csv-quoting"],
      runner: countingRunner,
      now,
      real: {
        store,
        as: "alex",
        token,
        paidApproved: true,
        version: "0.9.166",
        buildDigest: "b".repeat(64),
        billingOf: () => "api-key",
      },
    });
    expect(called).toBe(1);
    expect(budgetReport.trials[0]!.outcome).toBe("pass");
    expect(budgetReport.trials[0]!.cost.apiMicrousd).toBe(500_000);
    expect(budgetReport.trials[1]!.outcome).toBe("error");
    expect(budgetReport.trials[1]!.dispatches).toBe(0);
    expect(budgetReport.trials[1]!.why).toMatch(/budget|spend limit/i);

    // Actual spend is recorded in eval_campaign/eval_attempt/eval_invocation AND visible in spendItems!
    expect(budgetReport.campaignId).toBeTruthy();
    const spent = campaignSpending(store, budgetReport.campaignId!);
    expect(spent.apiMicrousd).toBe(500_000);
    const month = monthOf(now());
    const recordedSpend = spendItems(store.raw(), month.from, month.to).filter(i => i.kind === "eval");
    expect(recordedSpend.reduce((s, i) => s + (i.microusd ?? 0), 0)).toBe(500_000);
  });

  test("F1: real Lead arm runs Toolroll orchestration + real review in an isolated world and reports true dispatches and findings", async () => {
    // Configure distinct primary + final review models on the host store so Lead world inherits real multi-model routing.
    store.setPhaseConfig("installation", "plan", "claude", "claude-sonnet-5-5", "alex", now());
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", now());
    store.setPhaseConfig("installation", "review", "claude", "claude-opus-5-5", "alex", now());
    store.setPhaseTierConfig("installation", "review", "strong", "codex", "gpt-5.4", "alex", now());

    let latestPatch = "";
    stubReviewRemote(() => latestPatch);

    const makeReviewAgent = (replies: BuildFinding[][]): Runner => {
      let idx = 0;
      return async (file, args, options) => {
        const prompt = options?.stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
        const invariants = [...new Set([...prompt.matchAll(/^\| ([^\s:]+:[^\s[]+) \[/gm)].map(m => m[1]!))]
          .map(id => ({ id, status: "satisfied" as const, note: "Verified." }));
        const findings = replies[Math.min(idx, replies.length - 1)] ?? [];
        idx++;
        options?.onSpawn?.(fakePid(idx + 20));
        const payload = { version: 1, findings, ...(invariants.length === 0 ? {} : { invariants }) };
        if (file === "codex" || args.includes("exec")) {
          return { code: 0, stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } })}\n`, stderr: "", timedOut: false, notFound: false };
        }
        return { code: 0, stdout: JSON.stringify({ structured_output: payload, session_id: `lead-eval-rev-${idx}`, total_cost_usd: 0.05 }), stderr: "", timedOut: false, notFound: false };
      };
    };

    const driveLeadWorld = (reviewReplies: BuildFinding[][]): LeadWorldDriver => async (ctx) => {
      const world = openStore(ctx.worldDb);
      const prevGate = process.env[EVAL_GATE_ENV];
      process.env[EVAL_GATE_ENV] = ctx.gateDir;
      try {
        const gitRaw = (...args: string[]) => execFileSync("git", args, {
          cwd: ctx.repo,
          encoding: "utf8",
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        });
        const git = (...args: string[]) => gitRaw(...args).trim();
        const revAgent = makeReviewAgent(reviewReplies);
        const initialBase = git("rev-parse", "HEAD");
        const simulatedBuild = (taskId: string, step: number): number => {
          const ref = world.lookupRef(taskId)!;
          writeFileSync(join(ctx.repo, "index.mjs"), `export function paginate(items, limit) { return { items: items.slice(0, limit), next: items.length > limit ? String(limit) : null }; } // r${step}\n`);
          git("add", "index.mjs");
          git("commit", "-qm", `round ${step}`);
          const head = git("rev-parse", "HEAD");
          const realPatch = gitRaw("diff", initialBase, head);
          latestPatch = realPatch;
          const authority = world.routeAuthorityFor(ref.id, "builder");
          if (!authority?.ok) throw new Error("world builder route");
          const runId = world.startRun({
            taskRef: ref.id,
            leaseId: `lease-${taskId}-${step}`,
            runner: ctx.workerName,
            branch: `so/${taskId}`,
            worktree: ctx.repo,
            route: authority.stamp,
            now: now(),
          });
          takeEvalDispatch(`run:${runId}`, { [EVAL_GATE_ENV]: ctx.gateDir }, now());
          world.stampProviderStart(runId, now());
          recordRunBillingBasis(world, runId, "evidence");
          world.recordUsage(runId, { tokensIn: 1000, tokensOut: 400, costUsd: 0.12 });
          world.settleRunSpend(runId, now());
          world.stampRun(runId, { scopeDigest: world.getScope(taskId)!.digest, baseRevision: initialBase });
          storeEvidence(world, ctx.evidenceRoot, runId, "terminal-diff", "terminal-diff.patch", Buffer.from(realPatch), "git diff", now(), { captureStatus: "ok" });
          storeEvidence(world, ctx.evidenceRoot, runId, "check-log", "check.txt", Buffer.from("ok"), ctx.task.verifyCmd, now(), { captureStatus: "ok" });
          storeEvidence(world, ctx.evidenceRoot, runId, "handoff", "handoff.json", handoffBytes(runId, {
            result: {
              outcome: "succeeded",
              conclusion: `Built round ${step}.`,
              changes: [{ path: "index.mjs", summary: "Updated cursor tie-break." }],
              verification: [],
              decisions: [],
              assumptions: [],
              notDone: [],
              risks: [],
              followUps: [],
              artifacts: ["terminal-diff.patch"],
              head: { branch: `so/${taskId}`, sha: head },
              rootCause: "Cursor pagination omitted tie-breaking on duplicate timestamps.",
              checkedSurfaces: ["index.mjs:paginate"],
            } as never,
          }), "composed at completion", now(), { captureStatus: "ok" });
          world.recordOutcomeFacts(runId, { headRevision: head, handoff: `Built round ${step}.` });
          world.finishRun(runId, { outcome: "built", committed: true, now: now() });
          world.setTaskState(taskId, "done", now());
          sealVerificationReceipt(world, ctx.evidenceRoot, runId, head, world.liveVerifyCommand(ctx.repo)!, { configured: true, ran: true, exitCode: 0 }, now());
          maybeRequestAutoReview(world, ctx.repo, runId, true, false, now(), ctx.evidenceRoot);
          return runId;
        };

        // Round 1 build + real Toolroll buildReviewPass
        const run1 = simulatedBuild("work", 1);
        const r1 = await buildReviewPass(world, {
          runner: ctx.workerName,
          token: ctx.workerToken,
          repos: [ctx.repo],
          root: ctx.evidenceRoot,
          clock: now,
          agent: revAgent,
        });
        if (reviewReplies.length > 1) expect(r1[0]).toEqual({ run: run1, outcome: "sent-back", detail: expect.any(String) });
        const rev1 = buildReviewOf(world, run1)?.sentBackAs ?? null;
        if (rev1 !== null) {
          // Round 2 revision build + primary incremental review + independent final review!
          const run2 = simulatedBuild(rev1, 2);
          // Close the round-1 finding as verified/waived or let review settle clean on functional finding.
          await buildReviewPass(world, {
            runner: ctx.workerName,
            token: ctx.workerToken,
            repos: [ctx.repo],
            root: ctx.evidenceRoot,
            clock: now,
            agent: revAgent,
          });
          if (world.openReviewRequests().length > 0) {
            await buildReviewPass(world, {
              runner: ctx.workerName,
              token: ctx.workerToken,
              repos: [ctx.repo],
              root: ctx.evidenceRoot,
              clock: now,
              agent: revAgent,
            });
          }
          void run2;
        }
      } finally {
        if (prevGate === undefined) delete process.env[EVAL_GATE_ENV];
        else process.env[EVAL_GATE_ENV] = prevGate;
        world.close();
      }
    };

    try {
      // Scenario 1: Round 1 HIGH -> sent back -> Round 2 clean primary + final review with 1 MEDIUM + 1 LOW!
      // Total true dispatches = 5 (2 builds + 2 primary reviews + 1 final review), NOT hardcoded 3!
      // Total true findings = 0H / 1M / 1L (total 2), NOT hardcoded 0!
      const report1 = await runLeadCompareEval({
        mode: "real",
        arms: ["lead"],
        cases: ["paginate-cursor"],
        now,
        real: {
          store,
          as: "alex",
          token,
          paidApproved: true,
          version: "0.9.166",
          buildDigest: "b".repeat(64),
          billingOf: () => "subscription",
        },
        leadWorldDriver: driveLeadWorld([
          [{ severity: "HIGH", file: "index.mjs", line: 1, scenario: "Duplicate timestamps skip rows.", invariantClass: "functional" }],
          [
            { severity: "MEDIUM", file: "index.mjs", line: 1, scenario: "Cursor should reject negative limit." },
            { severity: "LOW", file: "index.mjs", line: 1, scenario: "Document cursor format." },
          ],
          [
            { severity: "MEDIUM", file: "index.mjs", line: 1, scenario: "Cursor should reject negative limit." },
            { severity: "LOW", file: "index.mjs", line: 1, scenario: "Document cursor format." },
          ],
        ]),
      });

      const trial1 = report1.trials[0]!;
      expect(trial1.arm).toBe("lead");
      expect(trial1.checksPassed).toBe(true);
      expect(trial1.dispatches).toBe(5);
      // Round 1's HIGH stays tracked as 1 unresolved blocker alongside Round 2's 1 MEDIUM + 1 LOW (real review findings, never hardcoded 0!).
      expect(trial1.reviewFindings).toEqual({ high: 1, medium: 1, low: 1, total: 3 });
      expect(trial1.outcome).toBe("fail");

      // Scenario 2: Single build + single review with 1 MEDIUM (no send-back, no final pass trigger) -> true dispatches = 2, findings = 0H/1M/0L!
      const report2 = await runLeadCompareEval({
        mode: "real",
        arms: ["lead"],
        cases: ["paginate-cursor"],
        now,
        real: {
          store,
          as: "alex",
          token,
          paidApproved: true,
          version: "0.9.166",
          buildDigest: "b".repeat(64),
          billingOf: () => "subscription",
        },
        leadWorldDriver: driveLeadWorld([
          [{ severity: "MEDIUM", file: "index.mjs", line: 1, scenario: "Handle empty array explicitly." }],
        ]),
      });
      const trial2 = report2.trials[0]!;
      expect(trial2.dispatches).toBe(2);
      expect(trial2.reviewFindings).toEqual({ high: 0, medium: 1, low: 0, total: 1 });
      expect(trial2.outcome).toBe("pass");
    } finally {
      vi.restoreAllMocks();
    }
  });

  test("F2: reports bind a deterministic task-definition digest and tested build identity (version + git SHA)", async () => {
    const tasks = compareTasks(["paginate-cursor", "csv-quoting"]);
    const report = await runLeadCompareEval({
      mode: "scripted",
      arms: ["lead"],
      cases: ["paginate-cursor", "csv-quoting"],
      k: 1,
      now,
    });

    // Task-definition digest binds every selected task's exact definition (title, goal, verifyCmd, fixture bytes).
    expect(report.taskDefinitionDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.taskDigests).toEqual({
      "paginate-cursor": compareTaskDigest(tasks[0]!),
      "csv-quoting": compareTaskDigest(tasks[1]!),
    });
    // Changing a task's goal or fixture changes its digest deterministically.
    const mutated = { ...tasks[0]!, goal: `${tasks[0]!.goal} (changed)` };
    expect(compareTaskDigest(mutated)).not.toBe(compareTaskDigest(tasks[0]!));

    // Selecting a different subset produces a different overall taskDefinitionDigest.
    const singleReport = await runLeadCompareEval({
      mode: "scripted",
      arms: ["lead"],
      cases: ["paginate-cursor"],
      k: 1,
      now,
    });
    expect(singleReport.taskDefinitionDigest).not.toBe(report.taskDefinitionDigest);

    // Build identity carries package version and tested git SHA (from checkout or explicit override).
    expect(report.buildIdentity.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(report.buildIdentity.gitSha).toMatch(/^[0-9a-f]{40,64}$/);

    // Persisted report round-trips both bindings cleanly, and CLI output surfaces them.
    const file = compareReportsPath(db)!;
    saveCompareReport(file, report);
    const [loaded] = loadCompareReports(file);
    expect(loaded?.taskDefinitionDigest).toBe(report.taskDefinitionDigest);
    expect(loaded?.taskDigests).toEqual(report.taskDigests);
    expect(loaded?.buildIdentity).toEqual(report.buildIdentity);

    const rendered = renderCompareReportLines(report).join("\n");
    expect(rendered).toContain(report.buildIdentity.version);
    expect(rendered).toContain(report.buildIdentity.gitSha!.slice(0, 8));
    expect(rendered).toContain(report.taskDefinitionDigest.slice(0, 12));
  });

  test("B2 (Lead world): refuses paid/unapproved repair or strong providers before any call, and re-checks live billing & host+world budgets immediately before every dispatch", async () => {
    // 1. Routine plan/build/review are subscription claude, but repair is paid/unapproved openrouter -> REFUSED before any call!
    store.setPhaseConfig("installation", "plan", "claude", "claude-sonnet-5-5", "alex", now());
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", now());
    store.setPhaseConfig("installation", "review", "claude", "claude-opus-5-5", "alex", now());
    store.setPhaseConfig("installation", "repair", "openrouter", "openai/gpt-5.4", "alex", now());

    let driverCalls = 0;
    const trackingDriver: LeadWorldDriver = async () => {
      driverCalls++;
    };

    const repairBlocked = await runLeadCompareEval({
      mode: "real",
      arms: ["lead"],
      cases: ["paginate-cursor"],
      now,
      real: {
        store,
        as: "alex",
        token,
        paidApproved: false,
        version: "0.9.166",
        buildDigest: "b".repeat(64),
      },
      leadWorldDriver: trackingDriver,
    });
    expect(driverCalls).toBe(0);
    expect(repairBlocked.trials).toHaveLength(1);
    expect(repairBlocked.trials[0]!.outcome).toBe("error");
    expect(repairBlocked.trials[0]!.dispatches).toBe(0);
    expect(repairBlocked.trials[0]!.why).toMatch(/openrouter/i);
    expect(repairBlocked.trials[0]!.why).toMatch(/allow-paid|paid/i);

    // 2. Routine repair cleared, but review.strong is paid/unapproved codex -> REFUSED before any call!
    store.clearPhaseConfig("installation", "repair");
    store.setPhaseTierConfig("installation", "review", "strong", "codex", "gpt-5.4", "alex", now());
    const strongBlocked = await runLeadCompareEval({
      mode: "real",
      arms: ["lead"],
      cases: ["paginate-cursor"],
      now,
      real: {
        store,
        as: "alex",
        token,
        paidApproved: false,
        version: "0.9.166",
        buildDigest: "b".repeat(64),
        billingOf: p => (p === "codex" ? "api-key" : "subscription"),
      },
      leadWorldDriver: trackingDriver,
    });
    expect(driverCalls).toBe(0);
    expect(strongBlocked.trials[0]!.outcome).toBe("error");
    expect(strongBlocked.trials[0]!.dispatches).toBe(0);
    expect(strongBlocked.trials[0]!.why).toMatch(/codex/i);
    expect(strongBlocked.trials[0]!.why).toMatch(/allow-paid|paid/i);

    // 3. Mid-trial live billing flip: codex is subscription at admission, then flips to paid/unapproved BEFORE its review dispatch -> REFUSED before invoking codex!
    let latestPatch = "";
    stubReviewRemote(() => latestPatch);
    try {
      let codexBilling: "subscription" | "api-key" = "subscription";
      const spawnedProviders: string[] = [];
      const flipReviewAgent: Runner = async (file, _args, options) => {
        spawnedProviders.push(file);
        options?.onSpawn?.(fakePid(40 + spawnedProviders.length));
        return {
          code: 0,
          stdout: JSON.stringify({ structured_output: { version: 1, findings: [] }, session_id: `rev-${spawnedProviders.length}`, total_cost_usd: 0.05 }),
          stderr: "",
          timedOut: false,
          notFound: false,
        };
      };

      const makeSingleBuildAndReviewDriver = (opts: {
        onAfterBuild?: (world: Store, buildRunId: number) => void;
        buildCostUsd: number;
        buildPaidApi?: boolean;
        reviewAgent: Runner;
      }): LeadWorldDriver => async (ctx) => {
        const world = openStore(ctx.worldDb);
        const prevGate = process.env[EVAL_GATE_ENV];
        process.env[EVAL_GATE_ENV] = ctx.gateDir;
        try {
          const gitRaw = (...args: string[]) => execFileSync("git", args, {
            cwd: ctx.repo,
            encoding: "utf8",
            env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
          });
          const git = (...args: string[]) => gitRaw(...args).trim();
          const initialBase = git("rev-parse", "HEAD");
          const ref = world.lookupRef("work")!;
          writeFileSync(join(ctx.repo, "index.mjs"), "export function paginate(items, limit) { return { items: items.slice(0, limit), next: null }; } // updated\n");
          git("add", "index.mjs");
          git("commit", "-qm", "build round 1");
          const head = git("rev-parse", "HEAD");
          latestPatch = gitRaw("diff", initialBase, head);
          const authority = world.routeAuthorityFor(ref.id, "builder");
          if (!authority?.ok) throw new Error("world builder route");
          const runId = world.startRun({
            taskRef: ref.id,
            leaseId: "lease-work-1",
            runner: ctx.workerName,
            branch: "so/work",
            worktree: ctx.repo,
            route: authority.stamp,
            now: now(),
          });
          const buildSlot = takeEvalDispatch(`run:${runId}`, { [EVAL_GATE_ENV]: ctx.gateDir }, now(), authority.stamp.provider);
          expect(buildSlot).toMatchObject({ active: true, ok: true });
          world.stampProviderStart(runId, now());
          recordRunBillingBasis(world, runId, "evidence");
          if (opts.buildPaidApi) world.fixRunBilling(runId, "api-key", now());
          world.recordUsage(runId, { tokensIn: 1000, tokensOut: 400, costUsd: opts.buildCostUsd });
          world.settleRunSpend(runId, now());
          world.stampRun(runId, { scopeDigest: world.getScope("work")!.digest, baseRevision: initialBase });
          storeEvidence(world, ctx.evidenceRoot, runId, "terminal-diff", "terminal-diff.patch", Buffer.from(latestPatch), "git diff", now(), { captureStatus: "ok" });
          storeEvidence(world, ctx.evidenceRoot, runId, "check-log", "check.txt", Buffer.from("ok"), ctx.task.verifyCmd, now(), { captureStatus: "ok" });
          world.recordOutcomeFacts(runId, { headRevision: head, handoff: "Built round 1." });
          world.finishRun(runId, { outcome: "built", committed: true, now: now() });
          world.setTaskState("work", "done", now());
          sealVerificationReceipt(world, ctx.evidenceRoot, runId, head, world.liveVerifyCommand(ctx.repo)!, { configured: true, ran: true, exitCode: 0 }, now());
          maybeRequestAutoReview(world, ctx.repo, runId, true, false, now(), ctx.evidenceRoot);
          opts.onAfterBuild?.(world, runId);
          await buildReviewPass(world, {
            runner: ctx.workerName,
            token: ctx.workerToken,
            repos: [ctx.repo],
            root: ctx.evidenceRoot,
            clock: now,
            agent: opts.reviewAgent,
          });
        } finally {
          if (prevGate === undefined) delete process.env[EVAL_GATE_ENV];
          else process.env[EVAL_GATE_ENV] = prevGate;
          world.close();
        }
      };

      // Configure review routine to codex so review pass attempts to invoke codex right after build.
      store.setPhaseConfig("installation", "review", "codex", "gpt-5.4", "alex", now());
      const flipped = await runLeadCompareEval({
        mode: "real",
        arms: ["lead"],
        cases: ["paginate-cursor"],
        now,
        real: {
          store,
          as: "alex",
          token,
          paidApproved: false,
          version: "0.9.166",
          buildDigest: "b".repeat(64),
          billingOf: p => (p === "codex" ? codexBilling : "subscription"),
        },
        leadWorldDriver: makeSingleBuildAndReviewDriver({
          buildCostUsd: 0.1,
          reviewAgent: flipReviewAgent,
          onAfterBuild: () => {
            codexBilling = "api-key";
          },
        }),
      });
      expect(spawnedProviders).toEqual([]);
      expect(flipped.trials[0]!.outcome).toBe("error");
      expect(flipped.trials[0]!.dispatches).toBe(1);
      expect(flipped.trials[0]!.why).toMatch(/codex/i);
      expect(flipped.trials[0]!.why).toMatch(/allow-paid|paid/i);

      // 4. Mid-trial host budget exhaustion: paidApproved=true, $0.40 hard-stop host budget;
      //    Build 1 spends $0.50 in worldDb (before host recordEvalAttempt runs) -> Review 2 MUST be refused before invoking provider!
      store.setPhaseConfig("installation", "review", "claude", "claude-opus-5-5", "alex", now());
      store.clearPhaseTierConfig("installation", "review", "strong");
      store.setBudget({ scope: "installation", key: "*", limitMicrousd: 400_000, hardStop: true }, "alex", now());

      const reviewCallsAfterBudget: string[] = [];
      const budgetReviewAgent: Runner = async (file) => {
        reviewCallsAfterBudget.push(file);
        return { code: 0, stdout: "{}", stderr: "", timedOut: false, notFound: false };
      };
      const midBudget = await runLeadCompareEval({
        mode: "real",
        arms: ["lead"],
        cases: ["paginate-cursor"],
        now,
        real: {
          store,
          as: "alex",
          token,
          paidApproved: true,
          version: "0.9.166",
          buildDigest: "b".repeat(64),
          billingOf: () => "api-key",
        },
        leadWorldDriver: makeSingleBuildAndReviewDriver({
          buildCostUsd: 0.5,
          buildPaidApi: true,
          reviewAgent: budgetReviewAgent,
        }),
      });
      expect(reviewCallsAfterBudget).toEqual([]);
      expect(midBudget.trials[0]!.outcome).toBe("error");
      expect(midBudget.trials[0]!.dispatches).toBe(1);
      expect(midBudget.trials[0]!.why).toMatch(/budget|spend limit/i);

      // 5. Out-of-process / disk-only eval-gate spend check (no in-process hook registered):
      //    reading hostDb + worldDb directly from gate.json refuses unapproved paid providers AND exhausted host+world budgets.
      const diskGateDir = join(dir, "disk-gate");
      mkdirSync(diskGateDir, { recursive: true });
      openEvalGate(diskGateDir, {
        v: 2,
        max: 5,
        spend: {
          hostDb: db,
          person: "alex",
          paidApproved: false,
        },
      });
      const refusedDisk = takeEvalDispatch("run:99", { [EVAL_GATE_ENV]: diskGateDir }, now(), "openrouter");
      expect(refusedDisk).toMatchObject({ active: true, ok: false, why: expect.stringMatching(/openrouter/i) });
      expect(evalGateSlots(diskGateDir)).toEqual([]);
      expect(evalGateSpendRefusal(diskGateDir)).toMatch(/openrouter/i);

      // Disk-only host+world budget check: hostDb has $0.40 hard-stop budget and $0.00 spent;
      // worldDb has $0.50 settled API spend -> next paid dispatch via disk gate is refused BEFORE taking a slot!
      const diskWorldDb = join(dir, "disk-world.db");
      const diskWorld = openStore(diskWorldDb);
      try {
        diskWorld.createTask({ id: "w1", title: "Disk spend check" }, now());
        const wRef = diskWorld.lookupRef("w1")!;
        const wRun = diskWorld.startRun({
          taskRef: wRef.id,
          leaseId: "lease-disk-1",
          runner: "worker",
          branch: "so/w1",
          worktree: dir,
          role: "builder",
          provider: "openrouter",
          model: "openai/gpt-5.4",
          route: { routeDigest: "legacy", phase: "build", provider: "openrouter", model: "openai/gpt-5.4", chosen: "legacy" },
          now: now(),
        });
        diskWorld.stampProviderStart(wRun, now());
        diskWorld.fixRunBilling(wRun, "api-key", now());
        diskWorld.recordUsage(wRun, { costUsd: 0.5 });
        diskWorld.settleRunSpend(wRun, now());
      } finally {
        diskWorld.close();
      }
      const diskBudgetGateDir = join(dir, "disk-budget-gate");
      mkdirSync(diskBudgetGateDir, { recursive: true });
      openEvalGate(diskBudgetGateDir, {
        v: 2,
        max: 5,
        spend: {
          hostDb: db,
          worldDb: diskWorldDb,
          person: "alex",
          paidApproved: true,
        },
      });
      const refusedBudgetDisk = takeEvalDispatch("run:100", { [EVAL_GATE_ENV]: diskBudgetGateDir }, now(), "openrouter");
      expect(refusedBudgetDisk).toMatchObject({ active: true, ok: false, why: expect.stringMatching(/budget|spend limit/i) });
      expect(evalGateSlots(diskBudgetGateDir)).toEqual([]);
      expect(evalGateSpendRefusal(diskBudgetGateDir)).toMatch(/budget|spend limit/i);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
