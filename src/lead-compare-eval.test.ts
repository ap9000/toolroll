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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LeadPageView } from "./browser/views/settings-pages-view.js";
import type { LeadViewData } from "./browser/views/settings-types.js";
import { campaignSpending } from "./evals.js";
import {
  COMPARE_ARMS,
  compareReportsPath,
  compareTasks,
  compareViewDataOf,
  loadCompareReports,
  runLeadCompareEval,
  saveCompareReport,
  type CompareArmRunner,
} from "./lead-compare-eval.js";
import { runOperate } from "./operate.js";
import { addApprover } from "./scope.js";
import { monthOf, spendItems } from "./spend.js";
import { openStore, type Store } from "./store.js";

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
});
