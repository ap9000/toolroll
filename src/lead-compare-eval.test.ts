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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LeadPageView } from "./browser/views/settings-pages-view.js";
import type { LeadViewData } from "./browser/views/settings-types.js";
import {
  COMPARE_ARMS,
  compareReportsPath,
  compareTasks,
  compareViewDataOf,
  loadCompareReports,
  runLeadCompareEval,
  saveCompareReport,
} from "./lead-compare-eval.js";
import { runOperate } from "./operate.js";
import { addApprover } from "./scope.js";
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
});
