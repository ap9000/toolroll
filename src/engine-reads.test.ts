/** A result's cost is the run's real spend: an API-key build with no provider-reported cost shows its priced
 * run_spend.microusd (the web facts and the StepCard.costUsd the Mac, TUI and iPhone read), never "unmeasured"; a
 * subscription build keeps its API-price-equivalent wording. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { budgetedStatJson, parseNumstat, storeEvidence } from "./evidence.js";
import { addApprover, propose } from "./scope.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { checkScreenshotCapture } from "./check-screenshots.js";
import { runFacts, stepCardsOf, taskResultOf } from "./engine-reads.js";
import { withWorkReads } from "./work-reads.js";
import { RUN_LEVEL_ACTION } from "./check-levels.js";
import { CHECKS_STARTED, CHECKS_FINISHED, FOLLOW_UP_LOG, FOLLOW_UP_RECEIPT, requestFollowUpChecks } from "./result-follow-ups.js";
import { providerSpendRows, runSpendWords } from "./server/task-view-data.js";
import { NO_USAGE_WORDS, runCostWords } from "./summary.js";

let dir: string, store: Store;
const AT = new Date("2026-12-05T12:00:00.000Z");
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "so-engine-reads-")); store = openStore(join(dir, "orders.db")); });
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

let serial = 0;
/** One finished build with its own usage and its own run_spend row, as settleRunSpend leaves it. */
function build(fixture: { authMode: "api-key" | "subscription"; costUsd: number | null; spend: { microusd: number | null; billing: "api-key" | "subscription" } | null; tokens?: [number, number] }): number {
  const id = `t-${++serial}`;
  store.createTask({ id, title: id, filedBy: { name: "alex", kind: "person" } }, AT);
  const ref = store.refFor("built-in", id).id;
  const run = store.startRun({ taskRef: ref, leaseId: `l-${serial}`, runner: "b1", branch: `standing-orders/${id}`, worktree: `/w/${id}`,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "sonnet", chosen: "legacy" }, now: AT });
  store.finishRun(run, { outcome: "built", now: AT });
  store.handle.prepare("UPDATE run SET auth_mode = ?, cost_usd = ?, tokens_in = ?, tokens_out = ? WHERE id = ?")
    .run(fixture.authMode, fixture.costUsd, fixture.tokens?.[0] ?? null, fixture.tokens?.[1] ?? null, run);
  store.handle.prepare("DELETE FROM run_spend WHERE run = ?").run(run);
  if (fixture.spend !== null) {
    store.handle.prepare("INSERT INTO run_spend (run, microusd, source, billing, billing_fixed, priced_at) VALUES (?, ?, 'estimated', ?, 1, ?)")
      .run(run, fixture.spend.microusd, fixture.spend.billing, AT.toISOString());
  }
  return ref;
}

test("step cards scan check levels and follow-ups together once per request, including the assignment", () => {
  const ref = build({ authMode: "subscription", costUsd: null, spend: null });
  const family = store.taskFamilyOf(`t-${serial}`, null, true)!;
  expect(family.current.refId).toBe(ref);
  const db = store.handle, prepare = db.prepare.bind(db);
  let reads = 0;
  db.prepare = sql => {
    const statement = prepare(sql);
    if (/FROM action_ledger/i.test(sql)) {
      const get = statement.get.bind(statement), all = statement.all.bind(statement);
      statement.get = (...params) => {
        if (params.includes(RUN_LEVEL_ACTION) || params.includes(CHECKS_STARTED)) reads++;
        return get(...params);
      };
      statement.all = (...params) => {
        if (params.includes(RUN_LEVEL_ACTION) || params.includes(CHECKS_STARTED)) reads++;
        return all(...params);
      };
    }
    return statement;
  };
  const read = () => withWorkReads(() => stepCardsOf({ store, family, now: AT, evidenceRoot: dir,
    access: { principal: "operator", repos: null, includeUnplaced: true } }));
  read();
  expect(reads).toBe(1);
  read();
  expect(reads).toBe(2);
});

test("step cards read a task's stops once, and look for a workflow's setup only on a task a workflow filed", () => {
  build({ authMode: "subscription", costUsd: null, spend: null });
  const family = store.taskFamilyOf(`t-${serial}`, null, true)!, db = store.handle, prepare = db.prepare.bind(db), sent: string[] = [];
  db.prepare = sql => {
    const statement = prepare(sql);
    for (const name of ["get", "all"] as const) {
      const run = statement[name].bind(statement) as (...params: unknown[]) => never;
      statement[name] = ((...params: unknown[]) => { sent.push(sql); return run(...params); }) as never;
    }
    return statement;
  };
  withWorkReads(() => stepCardsOf({ store, family, now: AT, evidenceRoot: dir, access: { principal: "operator", repos: null, includeUnplaced: true } }));
  const times = (words: RegExp) => sent.filter(sql => words.test(sql)).length;
  expect(times(/^SELECT \* FROM run_stop WHERE run = /)).toBe(1);
  expect(times(/^SELECT \* FROM run_stop WHERE task_ref = /)).toBe(1);
  expect(times(/^SELECT filed_via FROM task_ref/)).toBe(0);
});

test("an API-key build priced from its tokens shows that spend, on the web and on the step card", () => {
  const ref = build({ authMode: "api-key", costUsd: null, spend: { microusd: 1_234_567, billing: "api-key" }, tokens: [12_000, 3_000] });
  const runs = store.runsFor(ref);
  expect(runs[0]).toMatchObject({ costUsd: null, spendBilling: "api-key", spendMicrousd: 1_234_567 });
  const words = runSpendWords(runs, null);
  expect(words).toBe("$1.23 · 15k tokens · measured");
  expect(words).not.toContain("unmeasured");
  expect(runFacts(runs).costUsd).toBe(1.234567);
});

test("a subscription build keeps its API-price equivalent, never its priced row", () => {
  const ref = build({ authMode: "subscription", costUsd: 0.5, spend: { microusd: 0, billing: "subscription" }, tokens: [1_000, 1_000] });
  const runs = store.runsFor(ref);
  expect(runSpendWords(runs, null)).toBe("$0.50 API-price equivalent from subscription usage (not an API charge) · 2k tokens");
  expect(runFacts(runs).costUsd).toBe(0.5);
});

test("an API-key build that reported nothing says the agent reported no usage, and a build with no spend row reads its reported cost", () => {
  const unpriced = store.runsFor(build({ authMode: "api-key", costUsd: null, spend: { microusd: null, billing: "api-key" } }));
  expect(runSpendWords(unpriced, null)).toBe("The agent reported no usage");
  expect(runFacts(unpriced).costUsd).toBeNull();
  const unsettled = store.runsFor(build({ authMode: "api-key", costUsd: 0.25, spend: null }));
  expect(unsettled[0]).toMatchObject({ spendBilling: null, spendMicrousd: null });
  expect(runFacts(unsettled).costUsd).toBe(0.25);
  expect(providerSpendRows(unpriced)).toEqual([{ provider: "claude", summary: "1 attempt(s) · 0 in / 0 out · The agent reported no usage" }]);
});

const unpricedWithTokens = () => store.runsFor(build({ authMode: "api-key", costUsd: null, spend: { microusd: null, billing: "api-key" }, tokens: [12_000, 3_000] }));

test("an API-key build that reported tokens but has no price shows its tokens and 'price unknown', never 'unmeasured'", () => {
  const runs = unpricedWithTokens();
  expect(runSpendWords(runs, null)).toBe("price unknown — 15k tokens");
  expect(providerSpendRows(runs)).toEqual([{ provider: "claude", summary: "1 attempt(s) · 12k in / 3k out · price unknown" }]);
  expect(runCostWords({ ...runs[0]!, costUsd: null })).toBe("price unknown — this provider reports tokens, not prices");
  for (const words of [runSpendWords(runs, null), providerSpendRows(runs)[0]!.summary, runCostWords({ ...runs[0]!, costUsd: null })]) expect(words).not.toContain("unmeasured");
  // A build with no spend row at all, only its API-key auth mode and tokens, reads the same.
  const unsettled = store.runsFor(build({ authMode: "api-key", costUsd: null, spend: null, tokens: [1_000, 0] }));
  expect(runSpendWords(unsettled, null)).toBe("price unknown — 1k tokens");
});

test("note 996: the attempt history and the result page say the same thing for an API-key build without a price", () => {
  // Nothing reported: no tokens and no dollar figure is "The agent reported no usage" on both surfaces.
  const silent = store.runsFor(build({ authMode: "api-key", costUsd: null, spend: { microusd: null, billing: "api-key" } }));
  expect(runCostWords(silent[0]!)).toBe(NO_USAGE_WORDS);
  expect(runSpendWords(silent, null)).toBe(NO_USAGE_WORDS);
  expect(providerSpendRows(silent)[0]!.summary).toBe(`1 attempt(s) · 0 in / 0 out · ${NO_USAGE_WORDS}`);
  // Recorded with no auth mode but api-key billing, it reads the same; still running, it is only "in progress".
  store.handle.prepare("UPDATE run SET auth_mode = NULL WHERE id = ?").run(silent[0]!.id);
  const noAuth = store.runsFor(silent[0]!.taskRef);
  expect(noAuth[0]).toMatchObject({ authMode: null, spendBilling: "api-key" });
  expect(runCostWords(noAuth[0]!)).toBe(NO_USAGE_WORDS);
  expect(runCostWords(silent[0]!, true)).toBe("usage in progress");
  // Tokens but no price: the tokens and "price unknown", never "unmeasured" or "no usage".
  const tokens = unpricedWithTokens();
  const words = [runCostWords(tokens[0]!), runSpendWords(tokens, null), providerSpendRows(tokens)[0]!.summary];
  expect(words).toEqual(["price unknown — this provider reports tokens, not prices", "price unknown — 15k tokens", "1 attempt(s) · 12k in / 3k out · price unknown"]);
  for (const one of words) { expect(one).not.toContain("unmeasured"); expect(one).not.toContain("no usage"); }
  // A subscription build with nothing reported keeps its own words.
  const subscription = store.runsFor(build({ authMode: "subscription", costUsd: null, spend: null }));
  expect(runCostWords(subscription[0]!)).toBe("subscription · no API-key spend");
  expect(runSpendWords(subscription, null)).toBe("not reported");
});

test("priced and unpriced API-key builds together: the dollars that are known, and the rest as 'price unknown'", () => {
  const priced = store.runsFor(build({ authMode: "api-key", costUsd: null, spend: { microusd: 1_234_567, billing: "api-key" }, tokens: [12_000, 3_000] }));
  const runs = [...priced, ...unpricedWithTokens()];
  expect(runSpendWords(runs, null)).toBe("$1.23 measured across 1/2 attempts — 1 price unknown · 30k tokens");
  expect(providerSpendRows(runs)).toEqual([{ provider: "claude", summary: "2 attempt(s) · 24k in / 6k out · $1.23 across 1/2 measured · 1 price unknown" }]);
  // One with tokens and one that reported nothing: the one with nothing reported no usage.
  const silent = store.runsFor(build({ authMode: "api-key", costUsd: null, spend: { microusd: null, billing: "api-key" } }));
  const both = [...unpricedWithTokens(), ...silent];
  expect(runSpendWords(both, null)).toBe("price unknown — 15k tokens from 1/2 attempts · 1 attempt(s) reported no usage");
  expect(providerSpendRows(both)[0]!.summary).toBe("2 attempt(s) · 12k in / 3k out · 1 price unknown · 1 reported no usage");
  expect(runSpendWords([...priced, ...silent], null)).toBe("$1.23 measured across 1/2 attempts — 1 reported no usage · 15k tokens from 1/2 attempts");
});

test("subscription wording is unchanged, and an unpriced API-key build beside it is 'price unknown'", () => {
  const subscription = store.runsFor(build({ authMode: "subscription", costUsd: 0.5, spend: { microusd: 0, billing: "subscription" }, tokens: [1_000, 1_000] }));
  expect(providerSpendRows(subscription)[0]!.summary).toBe("1 attempt(s) · 1k in / 1k out · $0.50 subscription API-price equivalent — not an API charge");
  const runs = [...subscription, ...unpricedWithTokens()];
  expect(runSpendWords(runs, null)).toBe("$0.50 API-price equivalent from subscription usage (not an API charge) · 17k tokens · 1 attempt(s) price unknown");
  expect(providerSpendRows(runs)[0]!.summary).toBe("2 attempt(s) · 13k in / 4k out · $0.50 subscription API-price equivalent — not an API charge · 1 price unknown");
  // A subscription run with tokens and no cost is not an API-key run: it keeps its own words.
  const subTokens = store.runsFor(build({ authMode: "subscription", costUsd: null, spend: null, tokens: [2_000, 0] }));
  expect(runSpendWords(subTokens, null)).toBe("unmeasured — 2k tokens, no dollar figure reported");
});

test.each(["complete", "other commit", "stopped", "skipped", "short log", "partial", "with skips", "failed", "unreadable"] as const)(
  "result evidence binds check output and screens to the selected build (%s)", scenario => {
    const ref = build({ authMode: "subscription", costUsd: null, spend: null });
    const repo = join(dir, "project"), head = "a".repeat(40), other = "a".repeat(39) + "b";
    store.placeTask(ref, repo, {}, AT);
    const run = store.runsFor(ref)[0]!.id;
    const taskId = `t-${serial}`;
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", AT);
    addApprover(store, "alex", AT);
    const scope = propose(store, { taskId, goal: "Check the build", touches: ["a.ts"],
      acceptance: [{ id: "c1", statement: "Checks run", how: null, evidence: ["manual-review"] }], now: AT });
    expect(store.sealScopeApproval(taskId, "alex", AT)).toBe(true);
    store.stampRun(run, { scopeDigest: scope.digest });
    store.setTaskState(taskId, "done", AT);
    store.recordOutcomeFacts(run, { headRevision: head });
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60000, approvedBy: "operator" }, AT);
    const log = storeEvidence(store, dir, run, "check-log", "check.txt", Buffer.from("(exit 0)"), "npm test", AT,
      { captureStatus: "ok", ...(scenario === "short log" ? { sourceBytesOriginal: 100 } : {}) });
    const exitCode = scenario === "failed" ? 1 : 0;
    sealVerificationReceipt(store, dir, run, scenario === "other commit" ? other : head, store.liveVerifyCommand(repo)!,
      scenario === "stopped" ? { configured: true, ran: false, attemptFailed: true, failure: "stopped-by-toolroll" }
        : { configured: true, ran: true, exitCode }, AT);
    const status = scenario === "skipped" ? "not-run" : exitCode ? "failed" : "passed";
    const suites = scenario === "failed" ? ["Unit", "Integration", "Contract", "App", "Flow"] : ["Project check"];
    store.recordRunCheck(run, { status, exitCode, suites: suites.map(name => ({ name, status, exitCode })) }, AT);
    if (scenario === "unreadable") appendFileSync(join(dir, store.getArtifact(log)!.key), "changed");
    if (scenario === "partial" || scenario === "with skips") {
      const empty = { state: "unknown" as const, passed: 0, skipped: 0, failed: 0, total: null };
      store.saveCheckProgress(run, { version: 1, final: true, line: `unit ✓ ${scenario === "partial" ? "1" : "1/2"} · flows ? · app ?`, suites: { flows: empty, app: empty,
        unit: { ...empty, state: "passed", passed: 1, skipped: scenario === "with skips" ? 1 : 0, total: 2 } } }, AT);
    }
    for (const [name, revision] of [["phone", head], ["old", other]] as const) {
      storeEvidence(store, dir, run, "screenshot", name + ".png", Buffer.from("89504e470d0a1a0a", "hex"),
        checkScreenshotCapture("evidence/checks/" + name + ".png", revision, "png"), AT, { captureStatus: "ok" });
    }
    if (scenario === "complete") {
      const start = "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n+";
      const patch = start + "a".repeat(256 * 1024 - start.length - 4) + "\n@@ -2 +2 @@\n+b";
      storeEvidence(store, dir, run, "terminal-diff", "diff.patch", Buffer.from(patch), "git diff (exit 0)", AT);
      storeEvidence(store, dir, run, "diff-stat", "stat.json", budgetedStatJson(parseNumstat("2\t0\ta.ts\0", other, head)), "git diff --numstat (exit 0)", AT);
    }
    const result = taskResultOf(store, dir, store.taskFamilyOf(taskId, [repo], false)!, store.getRun(run), AT, { principal: "operator", repos: [repo] });
    if (scenario === "complete") expect.soft(result.evidence).toMatchObject({ patchTruncated: true, omittedLines: 0 });
    expect(result.screenshots.map(one => one.path)).toEqual(["evidence/checks/phone.png"]);
    const state = { complete: /passed/i, "other commit": /another version/i, stopped: /cut short/i, skipped: /skipped/i,
      "short log": /shortened/i, partial: /incomplete/i, "with skips": /incomplete/i, failed: /failed/i, unreadable: /unavailable/i }[scenario];
    expect(result.proof?.[0]).toMatchObject({ artifact: scenario === "unreadable" ? null : log, result: expect.stringMatching(state) });
    expect.soft(result.evidence).toMatchObject({ checks: {
      status: scenario === "complete" ? "passed" : scenario === "failed" ? "failed" : scenario === "stopped" ? "not-run" : "unavailable",
      stale: scenario === "other commit", shortened: scenario === "short log", skipped: scenario === "skipped" || scenario === "with skips",
      rows: result.proof?.slice(0, 4), omittedRows: scenario === "failed" ? 1 : 0,
      ...(scenario === "unreadable" ? { logArtifactId: null } : {}),
      ...(scenario === "failed" ? { exitCode: 1, logArtifactId: log } : {}),
    } });
    if (scenario === "partial" || scenario === "with skips") expect(result.proof?.[1]?.result).toMatch(scenario === "partial" ? /cut short/i : /skipped/i);
    if (scenario !== "complete") expect(JSON.stringify(result.proof)).not.toMatch(/passed/i);
    if (scenario === "complete") {
      const requested = requestFollowUpChecks(store, { runId: run, actor: "operator", level: "full" }, AT);
      if (!requested.ok) throw Error(requested.message);
      const request = requested.request;
      const id = storeEvidence(store, dir, run, "structured-output", "again.log", Buffer.from("done"), FOLLOW_UP_LOG, AT);
      const receipt = { version: 1, run, request, head, tested: other, level: "full", command: store.liveVerifyCommand(repo),
        result: { ran: true, exitCode: 0 }, log: { artifactId: id, sha256: store.getArtifact(id)!.sha256 } };
      storeEvidence(store, dir, run, "structured-output", "again.json", Buffer.from(JSON.stringify(receipt)), FOLLOW_UP_RECEIPT, AT);
      store.recordAction({ at: AT.toISOString(), actor: "system", repo, taskId: `t-${serial}`, runId: run,
        action: CHECKS_FINISHED, outcome: `${request}:passed`, source: "work", detail: "exit 0" });
      expect(taskResultOf(store, dir, store.taskFamilyOf(`t-${serial}`, [repo], false)!, store.getRun(run), AT).proof)
        .toMatchObject([{ artifact: log, result: expect.stringMatching(/passed/i) }, { artifact: id, result: expect.stringMatching(/another version/i) }]);
    }
  },
);
