/**
 * rm-87: Lead evals head-to-head vs Claude / Codex / Neon alone.
 *
 * Proves:
 *  1. Scripted/offline mode runs the exact same tasks across all 4 arms (lead, claude, codex, neon) with zero
 *     external provider or network calls, recording checks pass, review findings, API/subscription cost, and wall time.
 *  2. Results persist cleanly beside the DB (`saveCompareReport` / `loadCompareReports`, read-only safe when missing)
 *     and view cleanly via CLI `toolroll evals compare --json` and `toolroll evals compare --saved --json`.
 *  3. Real-mode comparisons (`--real`, `--allow-paid`, programmatic `mode: "real"`, standalone script `--real`) are
 *     disabled and refuse with a clear message before any runner/provider/spend path executes.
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
import {
  COMPARE_ARMS,
  CompareEvalRefusedError,
  REAL_COMPARE_DISABLED_MESSAGE,
  compareReportsPath,
  compareTaskDigest,
  compareTasks,
  compareViewDataOf,
  loadCompareReports,
  renderCompareReportLines,
  runLeadCompareEval,
  saveCompareReport,
  type CompareArmRunner,
} from "./lead-compare-eval.js";
import { EXIT, runOperate } from "./operate.js";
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

  test("real-mode comparisons are disabled across CLI, programmatic API, and standalone script without invoking any runner", async () => {
    // 1. Programmatic `mode: "real"` refuses immediately, even with a custom runner supplied (0 runner calls).
    let called = 0;
    const countingRunner: CompareArmRunner = async () => {
      called++;
      throw new Error("should never execute");
    };
    let caught: unknown = null;
    try {
      await runLeadCompareEval({ mode: "real", arms: ["lead", "claude"], cases: ["paginate-cursor"], runner: countingRunner, now });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CompareEvalRefusedError);
    expect((caught as CompareEvalRefusedError).reason).toBe("disabled");
    expect((caught as CompareEvalRefusedError).message).toBe(REAL_COMPARE_DISABLED_MESSAGE);
    expect(called).toBe(0);

    // 2. CLI `toolroll evals compare --real` refuses bare, with valid person credentials, with --allow-paid, and under lead token.
    store.close();
    const cases: readonly (readonly string[])[] = [
      ["compare", "--real", "--json"],
      ["compare", "--real", "--as", "alex", "--token", token, "--json"],
      ["compare", "--real", "--as", "alex", "--token", token, "--allow-paid", "--json"],
      ["compare", "--allow-paid", "--json"],
    ];
    for (const argv of cases) {
      const lines: string[] = [];
      const code = await runOperate("evals", [...argv], line => lines.push(line), { databaseFile: db, now: now() });
      expect(code, argv.join(" ")).toBe(EXIT.refused);
      expect(JSON.parse(lines.join("\n")), argv.join(" ")).toMatchObject({
        ok: false,
        command: "evals compare",
        reason: "disabled",
        message: REAL_COMPARE_DISABLED_MESSAGE,
      });
    }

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
      expect(leadCode).toBe(EXIT.refused);
      expect(JSON.parse(leadLines.join("\n"))).toMatchObject({
        ok: false,
        command: "evals compare",
        reason: "disabled",
        message: REAL_COMPARE_DISABLED_MESSAGE,
      });
    } finally {
      if (prevLead === undefined) delete process.env["TOOLROLL_LEAD_TOKEN"];
      else process.env["TOOLROLL_LEAD_TOKEN"] = prevLead;
      store = openStore(db);
    }

    // 3. Standalone scripts/lead-compare-eval.mjs --real refuses with the exact disabled message.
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
    expect(scriptStderr).toContain(REAL_COMPARE_DISABLED_MESSAGE);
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

  test("F2: reports bind a deterministic task-definition digest and tested build identity (version + git SHA)", async () => {
    const tasks = compareTasks(["paginate-cursor", "csv-quoting"]);
    const report = await runLeadCompareEval({
      mode: "scripted",
      arms: ["lead"],
      cases: ["paginate-cursor", "csv-quoting"],
      k: 1,
      now,
      buildIdentity: { version: "0.9.167", gitSha: "a".repeat(40), dirty: false },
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

    // Build identity carries package version and tested git SHA.
    expect(report.buildIdentity.version).toBe("0.9.167");
    expect(report.buildIdentity.gitSha).toBe("a".repeat(40));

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
});
