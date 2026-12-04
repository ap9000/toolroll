// @vitest-environment happy-dom
/** The plan sheet's content parity (docs/plans/task-page-steps.md "Content parity, enumerated"): every term a
 * person approves — its goal, requirements, granted paths, approach/steps, warnings, risks, dependencies, fallback
 * chain, agent assignments, coordinator attribution, and release terms — renders in `<PlanSheet>` from
 * `approvalSheetPartsData`, outside any `<details>` or hidden element (except the usual project settings and, for a
 * revision, the optional full plan steps). One case per shape a person approves: plain, repair, amended, fallback
 * chain, several agents, a report. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { PlanSheet } from "../browser/ui/plan-sheet.js";
import { renderExecutionPlanDocument } from "../plan.js";
import { RELEASE_CI_RUNNING_WORDS } from "../release-ci-hold.js";
import { canonicalChainJson, chainTermsLines, LIVE_CHAIN_VERSION, releaseAsksAgainWords, releaseCheckSentence, releaseTermsSentence, type ChainEntry, type Scope } from "../scope.js";
import { EVIDENCE_SHEET, type PlanContractView, type RouteView } from "../task-projection.js";
import { approvalSheetPartsData, type ApprovalSheetInput } from "./task-view-data.js";
import { approvalDecisionOf } from "../approval-summary.js";

const gemini = (model: string) => ({ provider: "gemini", model, approvalArgv: "auto_edit", maxTurns: "unsupported", repairMaxTurns: "unsupported",
  timeoutSeconds: 1800, repairTimeoutSeconds: 900, repairModel: "inherit" }) as unknown as ChainEntry["profile"];

const scopeOf = (extra: Partial<Scope> = {}): Scope => ({
  taskId: "t-1", goal: "Add subtract(a, b) next to add in src/math.js, with a test.", outOfScope: "The README and the build scripts",
  touches: ["src/math.js", "test/math.test.js", "/Users/someone/outside-the-project/notes.md"],
  acceptance: [
    { id: "c1", statement: "subtract(a, b) returns a minus b", evidence: ["check"], how: null },
    { id: "c2", statement: "The new function is shown working", evidence: ["screenshot", "manual-review"], how: null },
    { id: "c3", statement: "Only src/math.js and its test change", evidence: ["changed-path"], how: null },
  ],
  budgetMicrousd: 2_500_000, proposedAt: "2026-11-10T09:00:00.000Z", digest: "d".repeat(32), approvedAt: null, approvedBy: null, approvedDigest: null,
  qualityMode: "default", ...extra,
} as Scope);

const planDocument = renderExecutionPlanDocument({
  approach: "Add subtract right under add. Then cover it with one focused test, keeping the module's style.",
  milestones: ["Add subtract(a, b) to src/math.js, under add.", "Add a test for it in test/math.test.js.", "Run the project's checks."],
  dependencies: ["The existing test runner"], risks: ["add has no test of its own yet; this plan does not add one"],
  proof: ["subtract(a, b) returns a minus b", "The coverage report shows the new lines", "Only src/math.js and its test change, and no dependency is added"],
});

const route = (legs: { phase: "plan" | "build" | "repair" | "review"; provider: string; model: string }[]): RouteView => ({
  kind: "route", source: "proposed", legacy: null, problem: null, overrides: [], editable: false, editableWhy: null, replanOnPlanChange: false, digest: "r".repeat(32),
  choices: { plan: [], build: [], repair: [], review: [] },
  projection: { digest: "p".repeat(32), risk: "low", riskTitle: "Low risk", posture: "default", postureWords: "the default agents", demands: ["Touches tests"],
    legs: legs.map(one => ({ ...one, chosen: "recommended", tier: "standard", reasons: [`${one.phase} reason for ${one.model}`], problem: null,
      readiness: "ready", readinessReason: null, readinessRunner: null, observedAt: null, words: `${one.provider} · ${one.model}` })),
    summary: "Planner and builder chosen for a small change", halted: false, problems: [], size: null, sizeWords: null, sizeReason: null },
} as unknown as RouteView);

const amended: PlanContractView = { run: 41, sourceDigest: "s".repeat(32), filed: true, amendment: "The test file did not exist yet", current: true, changeWords: [],
  changes: [{ field: "touches", kind: "added", path: "test/math.test.js" }, { field: "goal", kind: "changed", before: "Add subtract", after: "Add subtract(a, b) next to add in src/math.js, with a test." }] };

const inputOf = (extra: Partial<ApprovalSheetInput> = {}): ApprovalSheetInput => ({
  surface: "task", action: "/t/t-1/approve", csrf: "c", nonce: "n", digest: "d".repeat(32), returnTo: null, scope: scopeOf(), planDocument, planContract: null,
  revision: null, revisionSourceHref: "", repairChain: null, route: null, coordinator: null, origin: null, deliverable: "branch", editHref: "#", notNowHref: "#",
  sticky: false, earlier: { active: 0, running: 0 }, edit: null, ...extra,
});

test("web approval data exposes the same optional decision object without changing complete terms", () => {
  const input = inputOf();
  const decision = approvalDecisionOf(input.scope, { title: "Subtract", planDocument, planner: { provider: "claude", model: "opus" },
    reviewOn: false, replan: false, planFailedChecks: false, finishedSimilarMinutes: [], waiting: { index: 2, total: 4 } });
  const before = approvalSheetPartsData(input).sheetData;
  const after = approvalSheetPartsData({ ...input, decision }).sheetData;
  expect(after).toEqual({ ...before, decision });
  expect(before.decision).toBeUndefined();
});

const chain = canonicalChainJson([{ profile: gemini("gemini-2.5-pro"), authMode: "subscription" }, { profile: gemini("gemini-2.5-flash"), authMode: "api-key" }], LIVE_CHAIN_VERSION);

const CASES: Record<string, ApprovalSheetInput> = {
  plain: inputOf(),
  repair: inputOf({ scope: scopeOf({ goal: "Add subtract(a, b) next to add. — repair exactly the unmet criteria named below; a comment cannot widen the scope. Unmet: c1." }),
    revision: { sourceTask: "t-0", sourceRun: 12, kind: "criterion-repair", lineage: null,
      comments: [{ path: "src/math.js", line: 3, note: "Unmet: c1. It returned a plus b.", author: "alex" }] },
    revisionSourceHref: "/r/12", earlier: { active: 1, running: 1 } }),
  amended: inputOf({ planContract: amended }),
  fallback: inputOf({ scope: scopeOf({ proposedChainJson: chain, candidate: "a".repeat(40) } as Partial<Scope>) }),
  agents: inputOf({ route: route([{ phase: "plan", provider: "claude", model: "opus" }, { phase: "build", provider: "claude", model: "sonnet" }, { phase: "review", provider: "codex", model: "gpt-5" }]),
    coordinator: { label: "ops-lead", filedAgo: "at 09:12" } }),
  report: inputOf({ deliverable: "report", planDocument: null }),
};

const renderPlanSheet = (input: ApprovalSheetInput): string => {
  const { sheetData } = approvalSheetPartsData(input);
  return renderToStaticMarkup(createElement(PlanSheet, { sheet: sheetData }));
};

/** The sheet's folds: the usual project settings, and a revision's optional "Full plan" steps. */
function onlyUsualFolded(sheet: string, revision: boolean): void {
  const host = document.createElement("div");
  host.innerHTML = sheet;
  const folds = [...host.querySelectorAll("details")];
  expect(folds.every(one => one.hasAttribute("data-terms-usual") || (revision && one.hasAttribute("data-plan-full")))).toBe(true);
  expect(folds.filter(one => one.hasAttribute("data-terms-usual")).length).toBeLessThanOrEqual(1);
  // The full plan holds none of the signed goal or requirements, and no risk.
  const full = host.querySelector("[data-plan-full]");
  if (full !== null) expect(full.querySelector(".approval-goal, .plan-sheet-done, [data-terms-warning], [data-terms-risky]")).toBeNull();
}

/** A revision's Full plan, read when checking advisory lead and steps. */
function fullPlanText(markup: string): string {
  const host = document.createElement("div");
  host.innerHTML = markup;
  return (host.querySelector("[data-plan-full]")?.textContent ?? "").replace(/\s+/g, " ");
}

/** The sheet's text a person can see: nothing folded, nothing hidden. */
function visibleText(markup: string): string {
  const host = document.createElement("div");
  host.innerHTML = markup;
  host.querySelectorAll("details, [hidden], [aria-hidden='true']").forEach(one => one.remove());
  return (host.textContent ?? "").replace(/\s+/g, " ");
}

for (const [name, input] of Object.entries(CASES)) {
  test(`plan sheet parity, ${name}: every signed term and proof is in the plan sheet, folded only as the usual settings or a revision's full plan`, () => {
    const sheet = renderPlanSheet(input);
    const revision = input.revision !== null || /— repair exactly/.test(input.scope.goal);
    onlyUsualFolded(sheet, revision);
    const shown = `${visibleText(sheet)} ${fullPlanText(sheet)}`;
    const vis = visibleText(sheet);
    // Goal & criteria statements + evidence words are always visible, never folded.
    for (const one of input.scope.acceptance) {
      expect(vis).toContain(one.statement);
      for (const kind of one.evidence) expect(vis).toContain(EVIDENCE_SHEET[kind]!);
    }
    // (A signed goal or a person's note may name one; the sheet itself never prints a criterion's id.)
    expect(sheet).not.toMatch(/<code>c[0-9]+<\/code>/);
    expect(shown).not.toContain("[requires:");
    // Exact signed grants as signed, even a path outside the project.
    for (const path of input.scope.touches) expect(vis).toContain(path);
    // Plan dependencies & risks are always visible under Before you approve.
    if (input.planDocument !== null) {
      expect(shown).toContain("Add subtract right under add.");
      expect(shown).toContain("Run the project's checks.");
      expect(vis).toContain("The existing test runner");
      expect(vis).toContain("add has no test of its own yet; this plan does not add one");
    }
    if (input.coordinator !== null) expect(vis).toContain(input.coordinator.label);
    if (input.revision !== null) {
      expect(vis).toContain("Unmet: c1. It returned a plus b.");
      expect(vis).toContain("src/math.js:3");
    }
    if (input.planContract != null && "amendment" in input.planContract) {
      expect(vis).toContain("The test file did not exist yet");
    }
  });
}

test("the fixtures carry what they are named for", () => {
  expect(chainTermsLines(CASES["fallback"]!.scope).length).toBeGreaterThan(1);
  const fallback = visibleText(renderPlanSheet(CASES["fallback"]!));
  // The paid fallback and an earlier running version are warnings: said under Before you approve.
  expect(fallback).toMatch(/Before you approve.*which spends money/);
  expect(visibleText(renderPlanSheet(CASES["repair"]!))).toMatch(/Before you approve.*An earlier version is still running/);
  expect(visibleText(renderPlanSheet(CASES["amended"]!))).toMatch(/Before you approve.*The plan makes 2 changes to what you filed/);
  // The lead is the approach's first sentence; the rest of the approach follows; the goal shows because it differs.
  const plain = visibleText(renderPlanSheet(CASES["plain"]!));
  expect(plain).toContain("Add subtract right under add.");
  expect(plain).toContain("Then cover it with one focused test");
  expect(plain).toContain("Steps");
  // A plan proof line no requirement already says follows Done when; one a requirement says isn't repeated.
  expect(plain).toContain("The coverage report shows the new lines");
  expect(plain.split("subtract(a, b) returns a minus b").length - 1).toBe(1);
  // A proof line that adds a condition to a requirement is its own line: only a word-for-word repeat is dropped.
  expect(plain).toContain("Only src/math.js and its test change, and no dependency is added");
  // No plan document: the goal leads and isn't said twice.
  const report = visibleText(renderPlanSheet(CASES["report"]!));
  expect(report.split("Add subtract(a, b) next to add in src/math.js, with a test.").length - 1).toBe(1);
  expect(report).toContain("Read-only: it reports back");
});

test("an older plan that doesn't parse keeps its text, as written", () => {
  const sheet = visibleText(renderPlanSheet(inputOf({ planDocument: "Just do it carefully.\nNo headings here." })));
  expect(sheet).toContain("Just do it carefully.");
});

test("a release's terms are in the plan sheet, whole: what later ships without asking, and what asks again, never folded", () => {
  const terms = { v: 1, repo: "/work/shop", packageVersion: "1.4.0", branch: "release-1.4.0", pr: 12, base: "main", approvedSha: "a".repeat(40), approvedTree: "b".repeat(40),
    policy: { v: 1, rules: 1, carry: true, protectProject: false, protectedPaths: ["src/billing"], limits: { lines: 400, files: 20, churn: 800 } },
    grant: { id: 3, digest: "g".repeat(16) }, access: "sandboxed", expiresAt: "2026-11-13T09:00:00.000Z" } as unknown as NonNullable<Scope["releaseTerms"]>;
  const markup = renderPlanSheet(inputOf({ scope: scopeOf({ releaseTerms: terms } as Partial<Scope>), releaseCiRunning: true }));
  expect(markup.match(/<details/g) ?? []).toEqual(["<details"]);
  expect(markup).toContain('<details class="approval-details terms-usual" data-terms-usual="">');
  const sheet = visibleText(markup);
  expect(sheet).toContain(releaseTermsSentence(terms));
  expect(sheet).toContain("ship without asking you again");
  for (const line of releaseAsksAgainWords(terms)) expect(sheet).toContain(line);
  expect(sheet).toContain("src/billing");
  expect(sheet).toContain(RELEASE_CI_RUNNING_WORDS);
  // A release that asks for every commit says so, with no carry rules to list.
  const every = visibleText(renderPlanSheet(inputOf({ scope: scopeOf({ releaseTerms: { ...terms, policy: { ...terms.policy, carry: false } } } as Partial<Scope>) })));
  expect(every).toContain("Every later commit asks for your approval again.");
  expect(every).not.toContain("What asks again");
  // A release check's purpose is said too (it reruns the same commit's check).
  const purpose = { v: 1, purpose: "release-check", repo: "/work/shop", packageVersion: "1.4.0", branch: "release-1.4.0", pr: 12, base: "main", approvedSha: "a".repeat(40),
    approvedTree: "b".repeat(40), grant: { id: 3, digest: "g".repeat(16) }, access: "sandboxed" } as unknown as NonNullable<Scope["releaseCheck"]>;
  expect(visibleText(renderPlanSheet(inputOf({ scope: scopeOf({ releaseCheck: purpose } as Partial<Scope>) })))).toContain(releaseCheckSentence(purpose));
  // An ordinary task's sheet has no Release part.
  expect(renderPlanSheet(CASES["plain"]!)).not.toContain("data-plan-release");
  // Both task and chat surfaces feed PlanSheet with the same un-folded release terms.
  for (const surface of ["task", "chat"] as const) {
    const form = renderPlanSheet(inputOf({ surface, scope: scopeOf({ releaseTerms: terms, releaseCheck: purpose } as Partial<Scope>), releaseCiRunning: true }));
    const before = visibleText(form);
    expect(before, surface).toContain(releaseTermsSentence(terms));
    expect(before, surface).toContain(releaseCheckSentence(purpose));
    expect(before, surface).toContain(RELEASE_CI_RUNNING_WORDS);
    for (const line of releaseAsksAgainWords(terms)) expect(before, surface).toContain(line);
    expect(renderPlanSheet(inputOf({ surface }))).not.toContain("data-plan-release");
  }
});

test("a revision whose plan can't be read as steps shows it all, in the open, with why", () => {
  const scope = scopeOf({ goal: "Add subtract(a, b) next to add. — repair exactly the unmet criteria named below; a comment cannot widen the scope. Unmet: c1." });
  const input = inputOf({ scope, planDocument: "WARNING: this changes production data.\nNo headings here.",
    revision: { sourceTask: "t-0", sourceRun: 12, kind: "criterion-repair", lineage: null, comments: [] }, revisionSourceHref: "/r/12" });
  const sheet = renderPlanSheet(input);
  // Nothing of it inside the Full plan fold (there is none for a plan with no steps), and its text in view.
  expect(sheet).not.toContain("data-plan-full");
  expect(visibleText(sheet)).toContain("WARNING: this changes production data.");
  expect(visibleText(sheet)).toContain("This plan couldn’t be read as steps, so it is shown as written.");
});

test("a revision leads with one sentence, and each limit it changes is a row under Before you approve, never folded", async () => {
  const { approvalSummaryOf } = await import("../approval-summary.js");
  const scope = scopeOf({ goal: "Add subtract(a, b) next to add. — repair exactly the unmet criteria named below; a comment cannot widen the scope. Unmet: c1." });
  const summary = approvalSummaryOf(scope, { usual: null, rules: null, revision: { sourceTask: "t-0", sourceRun: 12, hadPlan: true, problem: null,
    repair: { cap: null, remaining: null }, changed: [{ label: "network", was: "the agent's provider", now: "open — any host" }, { label: "writes", was: "only its checkout", now: "anywhere" }] } });
  const input = inputOf({ scope, summary, revision: { sourceTask: "t-0", sourceRun: 12, kind: "criterion-repair", lineage: null, comments: [] }, revisionSourceHref: "/r/12" });
  const host = document.createElement("div");
  host.innerHTML = renderPlanSheet(input);
  // One sentence: which build, and what it fixes.
  expect(host.querySelector("[data-plan-revision]")!.textContent).toBe("Revises build #12: fixes subtract(a, b) returns a minus b.");
  const before = host.querySelector('[data-plan-group="before"]')!;
  const rows = [...before.querySelectorAll("[data-plan-revision-changes] .approval-row")].map(row => row.textContent);
  expect(rows).toEqual(["Networkwas the agent's provider, now open — any host", "Writeswas only its checkout, now anywhere"]);
  expect(before.closest("details")).toBeNull();
  expect(before.textContent).toContain("Each extra attempt asks you first.");
});
