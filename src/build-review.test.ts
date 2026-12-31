import { checkEngineResponse, liveSessionWindowSchema } from "./contracts/engine-api.js";
import { runActivityOf } from "./task-activity.js";
import { agentsLiveOf } from "./agents-live.js";
import { stepCardsOf } from "./engine-reads.js";
import { setLiveCommands } from "./live-detail.js";
import { liveLogPath, liveDir } from "./live.js";
import { readMainWindow } from "./live-main-read.js";
import { liveWindowOf } from "./engine-service.js";
import { childHosts } from "../test/child-host.js";
import { prepareDynamic, startDynamic } from "./workflow-draft.js";
import * as gateway from "./invoke.js";
import * as hosts from "./run-host.js";
import { stubReviewRemote } from "../test/review-remotes.js";
import { NO_RECORDED_REMOTE, RemoteMains } from "./remote-main.js";
import { TEXT_LIMITS } from "./text-limits.js";
import { validateNote } from "./decision.js";
/**
 * One automatic review per finished build: queued only when the project's
 * switch is on and the approved check passed, run once by the project's
 * review phase agent, HIGH sends the work back once, everything else and
 * every failure reaches the person.
 */
import { runWords } from "./needs-you.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SettingsAreaPageView } from "./browser/views/settings-pages-view.js";
import { buildChecksSections } from "./server/settings.js";
import { execFileSync } from "node:child_process";
import { HANDOFF_HOLD } from "./checkout-hold.js";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { CONTROL_WRITER_WAIT_MS, openStore, type Store } from "./store.js";
import { awaitWriter, writerRecentlyBusy } from "./loop-yield.js";
import { addApprover, approve, propose } from "./scope.js";
import { readDisplayArtifact, readVerifiedArtifact, storeEvidence } from "./evidence.js";
import { reviewPartOf, buildReviewLines } from "./review-switch.js";
import { backfillReviewFindings, attachFindings, candidateReviewStanding, closeFinding, findingsOfTask, saveFindingAnswer, sendFinding, settleFindingAnswers } from "./findings.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { maybeRequestAutoReview } from "./dispose.js";
import { captureReviewContext, sealedReviewContext } from "./review-context.js";
import { builtInReadTools } from "./review-broker.js";
import { createRunReviewCheckTool } from "./review-checks.js";
import { changeCheckoutOnWrite, endedCheckout } from "../test/ended-checkout.js";
import { canRetryBuildReview, retryBuildReview, reviewBrief, reviewLimitRecorder, adoptReviewHost, buildReviewOf, buildReviewPass, fileReviewFollowUp, revisionNoteOf, splitReviewDiff, startReviewSlots, type BuildReviewReport } from "./build-review.js";
import { handoffBytes } from "../test/handoff-fixture.js";
import { createRunHostDir, runHostExitPath, writeRunHostRecord, writeRunHostSpec, type RunHostExitRecord, type RunHostRecord } from "./run-host.js";
import { parseBuildFindings, type BuildFinding } from "./reviewer.js";
import { assignmentOf } from "./assignment.js";
import { DEFAULT_LIVENESS_MS, register } from "./runner.js";
import { runOperate } from "./operate.js";
import { presetTerms, modeTermsJson, modeDigestOf, modeWords } from "./modes.js";
import { createDecisionServer } from "./serve.js";
import { recordRunCheckLevel } from "./check-levels.js";
import { fileAddTestsTask } from "./result-follow-ups.js";
import type { Runner } from "./builder.js";
import { fakePid } from "../test/fake-pid.js";

const REPO = "/repos/review";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PATCH = ["diff --git a/src/payouts.ts b/src/payouts.ts", "--- a/src/payouts.ts", "+++ b/src/payouts.ts", "@@ -1,2 +1,3 @@", "+export const limit = 100;", ""].join("\n");
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };

let reviewPatch = PATCH;
let remoteCommands: string[][] = [];
let dir: string, db: string, root: string, store: Store, token: string;
const now = () => new Date();

/** Extract required derived invariant IDs quoted in a review brief so mock reviewers answer them faithfully. */
function invariantsFromBrief(args: readonly string[], stdin?: string): { id: string; status: "satisfied"; note: string }[] {
  const prompt = stdin ?? (args.includes("-p") ? args[args.indexOf("-p") + 1] ?? "" : "");
  const ids = [...new Set([...prompt.matchAll(/^\| ([^\s:]+:[^\s[]+) \[/gm)].map(m => m[1]!))];
  return ids.map(id => ({ id, status: "satisfied" as const, note: "Verified." }));
}

/** A reviewer that replies with these findings and records what it was given. */
function reviewer(findings: BuildFinding[] | (() => Partial<typeof OK>), calls: { args: string[] }[] = []): Runner {
  return async (file, args, options) => {
    calls.push({ args: [...args] });
    // A fake provider pid that is not running, as the real transport records one.
    options?.onSpawn?.(fakePid(calls.length));
    if (typeof findings === "function") return { ...OK, ...findings() };
    const invariants = invariantsFromBrief(args, options?.stdin);
    const payload = { version: 1, findings, ...(invariants.length === 0 ? {} : { invariants }) };
    if (file === "codex" || args.includes("exec")) {
      return { ...OK, stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(payload) } })}\n` };
    }
    return { ...OK, stdout: JSON.stringify({ structured_output: payload, session_id: `review-${calls.length}` }) };
  };
}

/** A finished, committed build of `taskId` whose approved check exited `exit`. */
function finishedBuild(taskId: string, exit = 0, patch = PATCH, opts: { head?: string; base?: string; worktree?: string } = {}): number {
  reviewPatch = patch;
  const ref = store.lookupRef(taskId)!;
  const authority = store.routeAuthorityFor(ref.id, "builder");
  if (!authority?.ok) throw new Error("fixture route");
  const at = now();
  const buildHead = opts.head ?? HEAD;
  const buildBase = opts.base ?? BASE;
  const run = store.startRun({ taskRef: ref.id, leaseId: `lease-${taskId}`, runner: "builder-1", branch: `so/${taskId}`, worktree: opts.worktree ?? `/pool/${taskId}`, route: authority.stamp, now: at });
  store.stampRun(run, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: buildBase });
  storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from(patch), "git diff (exit 0)", at, { captureStatus: "ok" });
  storeEvidence(store, root, run, "check-log", "check.txt", Buffer.from(exit === 0 ? "1 passed" : "1 failed"), "npm test", at, { captureStatus: "ok" });
  storeEvidence(store, root, run, "handoff", "handoff.json", handoffBytes(run, {
    taskId,
    branch: `so/${taskId}`,
    base: buildBase,
    head: buildHead,
    conclusion: "Added the payout limit.",
    rootCause: "No defect — added the requested payout cap across callers.",
    checkedSurfaces: ["src/payouts.ts"],
  }), "builder handoff", at, { captureStatus: "ok" });
  store.recordOutcomeFacts(run, { headRevision: buildHead, handoff: "Added the payout limit." });
  store.finishRun(run, { outcome: "built", committed: true, now: at });
  store.setTaskState(taskId, "done", at);
  sealVerificationReceipt(store, root, run, buildHead, store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: exit }, at);
  return run;
}

function fileTask(taskId: string): void {
  const at = now();
  store.createTask({ id: taskId, title: "Cap payouts" }, at);
  store.placeTask(store.lookupRef(taskId)!.id, REPO);
  propose(store, { taskId, goal: "Reject payouts above the limit", acceptance: [{ id: "c1", statement: "Oversized payouts are rejected", how: null, evidence: ["check"] }], now: at });
  expect(approve(store, taskId, "alex", at, store.getScope(taskId)!.digest, token).ok).toBe(true);
}

function fileCandidateTask(taskId: string): void {
  const at = now();
  store.createTask({ id: taskId, title: "Release gate" }, at);
  store.placeTask(store.lookupRef(taskId)!.id, REPO);
  propose(store, { taskId, goal: "Verify the release candidate", acceptance: [{ id: "c1", statement: "The candidate passes its check", how: null, evidence: ["check"] }], candidate: HEAD, now: at });
  expect(approve(store, taskId, "alex", at, store.getScope(taskId)!.digest, token).ok).toBe(true);
}

function signHandsOff(): void {
  const terms = presetTerms("hands-off", new Date(Date.now() + 86_400_000).toISOString());
  store.signMode({ repo: REPO, name: "hands-off", termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alex", absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, now());
}

/** A task the automatic review sent back once under hands-off, and its revision's finished build (with a real git fix + settled reply), queued for review. */
async function revisionOfSendBack(): Promise<{ first: number; revision: string; second: number }> {
  signHandsOff();
  fileTask("work");
  const worktree = join(dir, "payouts-wt");
  mkdirSync(join(worktree, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: worktree, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
  git("init", "-q");
  writeFileSync(join(worktree, "src/payouts.ts"), "export const limit = 100;\n");
  git("add", "."); git("commit", "-qm", "initial");
  const head1 = git("rev-parse", "HEAD");
  writeFileSync(join(worktree, "src/payouts.ts"), "export const limit = 100;\nexport const check = (n: number) => n <= limit;\n");
  git("add", "."); git("commit", "-qm", "enforce payout limit");
  const head2 = git("rev-parse", "HEAD");

  const first = finishedBuild("work", 0, PATCH, { head: head1, worktree });
  maybeRequestAutoReview(store, REPO, first, true, false, now(), root);
  await pass(reviewer([{ severity: "HIGH", file: "src/payouts.ts", line: 1, scenario: "A payout of 101 is accepted because the limit is never checked.", invariantClass: "functional" }]));
  const revision = buildReviewOf(store, first)!.sentBackAs!;
  const second = finishedBuild(revision, 0, PATCH, { head: head2, base: head1, worktree });
  const revRef = store.lookupRef(revision)!.id;
  attachFindings(store, revRef, second, now());
  for (const f of findingsOfTask(store, revision).filter(one => one.state === "open")) {
    saveFindingAnswer(store, second, { key: "fix", finding: f.id, answer: "fixed", detail: "Added limit check in src/payouts.ts" }, now());
  }
  settleFindingAnswers(store, second, worktree, now());
  maybeRequestAutoReview(store, REPO, second, true, false, now(), root);
  return { first, revision, second };
}

/** Every task the automatic review filed as a follow-up. */
const followUpTasks = () => store.handle.prepare("SELECT external_id AS id FROM task_ref WHERE filed_via = 'automatic-review' ORDER BY id").all()
  .map(row => String(row["id"]));

const pass = (agent: Runner) =>buildReviewPass(store, { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent });
/** The policy log's review-switch entries, oldest first. */
const switchLog = () => store.handle.prepare("SELECT actor, repo, detail FROM action_ledger WHERE source = 'policy' AND action = 'automatic review' ORDER BY id").all()
  .map(row => ({ actor: String(row["actor"]), repo: String(row["repo"]), detail: String(row["detail"]) }));
const reviewers = (taskId: string) => store.runsFor(store.lookupRef(taskId)!.id).filter(run => run.role === "reviewer");
const assignment = (taskId: string) => assignmentOf(store, taskId, now(), { principal: "operator", repos: [REPO] }, root)!;

beforeEach(() => {
  remoteCommands = [];
  stubReviewRemote(() => reviewPatch, remoteCommands);
  dir = mkdtempSync(join(tmpdir(), "so-build-review-"));
  db = join(dir, "orders.db");
  // The CLI derives its evidence directory beside databaseFile; seed and read that same directory.
  root = join(dir, "evidence");
  store = openStore(db);
  const alex = addApprover(store, "alex", now());
  if (!alex.ok) throw new Error("fixture approver");
  token = alex.token;
  for (const phase of ["plan", "build"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", now());
  // The review phase agent differs from the builder, so the test sees which ran.
  store.setPhaseConfig("installation", "review", "claude", "opus", "alex", now());
  register(store, { name: "builder-1", host: "test", capacity: 4, repos: [REPO], now: now(), newToken: () => "tok-builder-1" });
  store.setVerifyCommand({ repo: REPO, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, new Date(Date.now() - 60_000));
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the review switch (c5)", () => {
  test("on by default when a reviewer is configured, off when no reviewer is set, explicit off stays off, and review show explains why", async () => {
    // Fixture configures review = claude · opus: unset switch defaults to on.
    expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: true, source: "default" });
    store.close();
    const cliText = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runOperate("review", args, line => lines.push(line), { databaseFile: db, now: now() });
      return { code, out: lines.join("\n") };
    };
    const cli = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runOperate("review", [...args, "--json"], line => lines.push(line), { databaseFile: db, now: now() });
      return { code, body: JSON.parse(lines.join("\n")) };
    };
    expect(await cliText("show", "--repo", REPO)).toMatchObject({ code: 0, out: expect.stringContaining("on: a reviewer is set") });
    expect(await cli("show", "--repo", REPO)).toMatchObject({ code: 0, body: { on: true, source: "default" } });

    // No reviewer (neither review nor plan configured, or ineligible gemini): unset switch defaults to off.
    store = openStore(db);
    store.clearPhaseConfig("installation", "review");
    store.clearPhaseConfig("installation", "plan");
    expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: false, source: "default" });
    store.setPhaseConfig("installation", "plan", "gemini", "gemini-2.5-pro", "alex", now());
    expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: false, source: "default" });
    // Restore Codex reviewer: unset switch is on again.
    store.setPhaseConfig("installation", "review", "codex", "gpt-5.4", "alex", now());
    expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: true, source: "default" });
    signHandsOff();
    expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: true, source: "hands-off" });
    expect(modeWords(presetTerms("hands-off", new Date(Date.now() + 86_400_000).toISOString())).join("\n")).toMatch(/one read-only review.*HIGH finding sends it back once/);
    store.close();

    expect(await cli("off", "--repo", REPO, "--as", "alex", "--token", `${token}x`)).toMatchObject({ code: 3, body: { ok: false } });
    expect(await cli("off", "--repo", REPO)).toMatchObject({ code: 2, body: { ok: false } });
    expect(await cli("off", "--repo", REPO, "--as", "alex", "--token", token)).toMatchObject({ code: 0, body: { ok: true, on: false, source: "project" } });
    // Explicit off stays off even with a configured reviewer.
    expect(await cli("show", "--repo", REPO)).toMatchObject({ body: { on: false, source: "project" } });
    expect(await cli("on", "--repo", REPO, "--as", "alex", "--token", token)).toMatchObject({ body: { on: true, source: "project" } });

    store = openStore(db);
    expect(switchLog()).toEqual([
      { actor: "alex", repo: REPO, detail: "on (hands-off default) → off" },
      { actor: "alex", repo: REPO, detail: "off → on" },
    ]);
  });

  test("Settings → Checks shows the switch and an approver turns it on with the password; the change is logged", async () => {
    // Clear configured reviewer/planner so the default starts off before turning it on via Settings → Checks.
    store.clearPhaseConfig("installation", "review");
    store.clearPhaseConfig("installation", "plan");
    const server: Server = createDecisionServer({ store, evidenceRoot: root, repo: REPO });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (address === null || typeof address !== "object") throw new Error("listen");
      const base = `http://127.0.0.1:${address.port}`;
      const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token }), redirect: "manual" });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const page = await (await fetch(`${base}/settings/checks?repo=${encodeURIComponent(REPO)}`, { headers: { cookie } })).text();
      expect(page).toMatch(/id="automatic-review"[\s\S]*Automatic review<[^>]*> · Off/);
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)![1]!;
      const post = (password: string) => fetch(`${base}/settings/checks`, { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ csrf, repo: REPO, act: "review", on: "1", password }), redirect: "manual" });
      expect((await post("wrong")).status).toBe(303);
      expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: false, source: "default" });
      expect((await post(token)).status).toBe(303);
      expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: true, source: "project", changedBy: "alex" });
      expect(switchLog()).toEqual([{ actor: "alex", repo: REPO, detail: "off (default) → on" }]);
      const after = await (await fetch(`${base}/settings/checks?repo=${encodeURIComponent(REPO)}&said=x`, { headers: { cookie } })).text();
      expect(after).toMatch(/id="automatic-review"[\s\S]*Automatic review<[^>]*> · On/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("a person who cannot change it sees the state without a control", () => {
    const html = renderToStaticMarkup(createElement(SettingsAreaPageView, {
      view: {
        kind: "settings-area",
        group: "projects",
        title: "Checks",
        said: null,
        problem: null,
        jump: [],
        askedSection: null,
        sections: buildChecksSections(REPO, false, "full", null, null, null, true, false, false, false),
      },
    }));
    expect(html).toMatch(/id="automatic-review"[\s\S]*Automatic review<[^>]*> · On/);
    expect(html).not.toContain('name="act" value="review"');
  });
});

describe("one review per finished build (c1)", () => {
  test("exact repeats reuse each finished pass, including an incremental review and its independent final", async () => {
    store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
    fileTask("repeat");
    store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/payouts.ts"] }, "alex", now());
    const calls: { args: string[] }[] = [];
    for (const [head, mode] of [[HEAD, "full"], ["c".repeat(40), "incremental"]] as const) {
      const low: BuildFinding = { severity: "LOW", file: "src/payouts.ts", line: 1, scenario: "The payout limit lacks units." };
      for (const repeat of [false, true]) {
        const run = finishedBuild("repeat", 0, PATCH, { head });
        if (mode === "incremental") {
          await captureReviewContext(store, async () => OK, {
            runId: run, taskRef: store.lookupRef("repeat")!.id, head, base: BASE, root, now, worktree: REPO,
            rubric: store.getScope("repeat")!.acceptance, patchPaths: new Set(["src/payouts.ts"]),
          });
          expect(sealedReviewContext(store, root, run, head)).not.toBeNull();
        }
        maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
        for (const kind of ["primary", "final"]) {
          const before = calls.length;
          const reports = await pass(reviewer(kind === "primary" ? [low] : [], calls));
          expect(reports[0]).toMatchObject({ run, outcome: "reviewed" });
          if (kind === "primary") expect(reports[0]?.detail).toContain("1 finding");
          expect.soft(calls.length - before, `${mode} ${kind} repeat=${repeat}`).toBe(repeat ? 0 : 1);
        }
        expect(store.handle.prepare("SELECT pass_kind, pass_mode, state FROM review_pass WHERE source_run = ? ORDER BY id").all(run)).toEqual([
          { pass_kind: "primary", pass_mode: mode, state: "reviewed" },
          { pass_kind: "final", pass_mode: "full", state: "reviewed" },
        ]);
      }
    }
  });

  test("closing a family finding without a candidate waiver invalidates reuse once", async () => {
    fileTask("repeat");
    const calls: { args: string[] }[] = [];
    const review = async () => {
      const run = finishedBuild("repeat");
      maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
      expect((await pass(reviewer([], calls)))[0]).toMatchObject({ run, outcome: "reviewed" });
    };
    const sent = sendFinding(store, { taskId: "repeat", source: "person", by: "operator", summary: "Confirm the payout units." }, now());
    if (!sent.ok) throw new Error(sent.message);
    await review();
    expect(closeFinding(store, {
      id: sent.id, expectedRound: sent.round, runId: null, head: null, scopeDigest: null, by: "operator", note: "Confirmed cents.",
    }, now())).toEqual({ ok: true });
    await review();
    expect(calls).toHaveLength(2);
    await review();
    expect(calls).toHaveLength(2);
  });

  test.each(["primary", "final"] as const)("a person's decision invalidates the previous %s review", async kind => {
    fileTask("repeat");
    if (kind === "final") {
      store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "operator", now());
      store.setApprovalRules(REPO, { notRequester: false, protectProject: false, protectedPaths: ["src/payouts.ts"] }, "operator", now());
    }
    const issue: BuildFinding = { severity: kind === "final" ? "HIGH" : "LOW", file: "src/payouts.ts", line: 1, scenario: "The limit is applied in cents instead of dollars." };
    const review = async (findings: BuildFinding[]) => {
      const run = finishedBuild("repeat");
      maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
      if (kind === "final") await pass(reviewer([]));
      const prompts: string[] = [];
      const agent = reviewer(findings);
      const reports = await pass((file, args, options) => {
        prompts.push(options?.stdin ?? args.join(" "));
        return agent(file, args, options);
      });
      expect(reports[0]).toMatchObject({ run, outcome: "reviewed" });
      return { run, prompts };
    };
    const first = await review([issue]);
    const finding = findingsOfTask(store, "repeat")[0]!;
    const note = "The input is already in cents.";
    expect(closeFinding(store, {
      id: finding.id, expectedRound: finding.rounds, runId: first.run, head: HEAD,
      scopeDigest: store.getScope("repeat")!.digest, by: "operator", note,
    }, now())).toEqual({ ok: true });

    const next = await review(kind === "final" ? [issue] : []);
    expect(next.prompts).toHaveLength(1);
    if (kind === "final") {
      expect(next.prompts[0]).not.toContain(note);
      expect(findingsOfTask(store, "repeat")).toMatchObject([{ id: finding.id, state: "open", waivedRun: null }]);
      expect(candidateReviewStanding(store, next.run, HEAD, store.getScope("repeat")!.digest).passed).toBe(false);
    } else {
      expect(next.prompts[0]).toContain(note);
      expect((await review([])).prompts).toHaveLength(0);
      expect(findingsOfTask(store, "repeat")).toMatchObject([{ id: finding.id, state: "closed" }]);
    }
  });

  test("nothing is queued while the switch is explicitly off or when the check failed", () => {
    store.setReviewSwitch(REPO, false, "alex", now());
    fileTask("off");
    const off = finishedBuild("off");
    maybeRequestAutoReview(store, REPO, off, true, false, now(), root);
    expect(buildReviewOf(store, off)).toBeNull();

    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("red");
    const red = finishedBuild("red", 1);
    maybeRequestAutoReview(store, REPO, red, true, false, now(), root);
    expect(buildReviewOf(store, red)).toBeNull();
    expect(store.openReviewRequests()).toEqual([]);
  });

  test("a passing release candidate check is never reviewed and reaches the person Ready", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileCandidateTask("gate");
    expect(store.getScope("gate")!.candidate).toBe(HEAD);
    const run = finishedBuild("gate");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    expect(buildReviewOf(store, run)).toBeNull();
    expect(store.handle.prepare("SELECT 1 FROM build_review WHERE run = ?").get(run)).toBeUndefined();
    expect(store.openReviewRequests()).toEqual([]);
    expect(await pass(reviewer([]))).toEqual([]);
    expect(reviewers("gate")).toHaveLength(0);
    expect(assignment("gate")).toMatchObject({ state: "ready-to-check", handoff: { kind: "result" } });
  });

  test("with the project's checks Off, a finished build is reviewed without a check", () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("off-checks");
    const run = finishedBuild("off-checks", 1);
    recordRunCheckLevel(store, { id: run, taskId: "off-checks", repo: REPO }, "off", "project", now());
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });
  });

  test("a review that could not queue while its checkout changed is picked up next pass", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("churn");
    const run = finishedBuild("churn");
    const ref = store.lookupRef("churn")!.id, at = now().toISOString();
    const first = store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, provider, parent_run, started_at, finished_at, outcome, review_attempt)
      VALUES (?, 'prior', 'builder-1', 'reviewer', 'claude', ?, ?, ?, 'failed', 1)`).run(ref, run, at, at).lastInsertRowid;
    store.handle.prepare("INSERT INTO run_stop (run, task_ref, requested_by, requested_via, requested_at, settled_at, settlement) VALUES (?, ?, 'alex', 'web', ?, ?, 'finished')").run(first, ref, at, at);
    const child = Number(store.handle.prepare(`INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at, finished_at, outcome, parent_run)
      VALUES (?, 'prior', 'builder-1', 'repair', 'claude', 'fixture', ?, ?, ?, 'failed', ?)`).run(ref, root, at, at, first).lastInsertRowid);
    endedCheckout(store, child, root);
    const restore = changeCheckoutOnWrite(store, child, root);
    try { maybeRequestAutoReview(store, REPO, run, true, false, now(), root); }
    finally { restore(); }
    expect(store.openReviewRequests()).toEqual([]);
    expect(await pass(reviewer([]))).toMatchObject([{ run, outcome: "reviewed" }]);
  });

  test("a passing build gets exactly one read-only reviewer run from the review phase agent before it reaches the person", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work");
    const run = finishedBuild("work");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });
    expect(store.openReviewRequests()).toHaveLength(1);
    // Held back from the person while the review is pending.
    expect(assignment("work")).toMatchObject({ state: "checking", handoff: null, review: { state: "pending" } });

    const calls: { args: string[] }[] = [];
    const agent = reviewer([], calls);
    const reports = await pass(async (...args) => {
      const result = await agent(...args);
      store.recordRunProcess(reviewers("work")[0]!.id, process.pid, now(), false);
      vi.spyOn(Date, "now").mockReturnValue(now().getTime() + 60_000);
      return result;
    });
    expect(reports).toEqual([{ run, outcome: "reviewed", detail: "0 findings, 0 high" }]);
    expect(calls).toHaveLength(1);
    const argv = calls[0]!.args;
    expect(argv[argv.indexOf("--model") + 1]).toBe("opus");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(argv).not.toContain("--resume");
    const brief = argv[argv.indexOf("-p") + 1]!;
    expect(brief).toContain("Reject payouts above the limit");
    expect(brief).toContain("c1: Oversized payouts are rejected");
    expect(brief).toContain("+export const limit = 100;");
    expect(brief).toContain("Run limits: time limit 30m wall clock · idle limit 10m without progress · turn limit 1,000 turns.");

    expect(reviewers("work")).toHaveLength(1);
    expect(reviewers("work")[0]).toMatchObject({ outcome: "no-change", parentRun: run, provider: "claude", model: "opus" });
    expect(assignment("work")).toMatchObject({ state: "ready-to-check", review: { state: "reviewed", high: [], followUps: [] } });

    // Nothing reviews it again: not a replayed disposition, not another pass.
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    expect(await pass(reviewer([], calls))).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(reviewers("work")).toHaveLength(1);
  });

  test("a sealed review leg survives low headroom without stepping down or settling as not-reviewed (and queues automatically when a reviewer is set)", async () => {
    store.setPhaseConfig("installation", "plan", "claude", "claude-opus-5-5", "alex", now());
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", now());
    store.setPhaseConfig("installation", "review", "claude", "claude-opus-5-5", "alex", now());
    // Low headroom (5% remaining < 20% floor) on claude.
    store.recordProviderLimits({
      provider: "claude",
      plan: "max",
      windows: [{ window: "five_hour", usedPercent: 95, windowMinutes: 300, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(), reached: false }],
    }, now());
    // No explicit review_switch row: Fix 7 defaults on because a reviewer is configured.
    expect(store.reviewSwitch(REPO, now())).toMatchObject({ on: true, source: "default" });

    fileTask("low-headroom-review");
    const run = finishedBuild("low-headroom-review");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "pending" });

    const calls: { args: string[] }[] = [];
    const reports = await pass(reviewer([], calls));
    expect(reports).toEqual([{ run, outcome: "reviewed", detail: "0 findings, 0 high" }]);
    expect(calls).toHaveLength(1);
    const argv = calls[0]!.args;
    expect(argv[argv.indexOf("--model") + 1]).toBe("claude-opus-5-5");
    expect(reviewers("low-headroom-review")[0]).toMatchObject({ provider: "claude", model: "claude-opus-5-5", outcome: "no-change" });
  });
});

/** A machine-only rerun of `taskId` on `head`, settled no-change as a regate's check of the same commit is; its receipt names `receiptHead`. */
function rerunAtHead(taskId: string, exit = 0, head = HEAD, receiptHead = head): number {
  const ref = store.lookupRef(taskId)!;
  const authority = store.routeAuthorityFor(ref.id, "builder");
  if (!authority?.ok) throw new Error("fixture route");
  const at = now();
  const run = store.startRun({ taskRef: ref.id, leaseId: `lease-${taskId}-rerun`, runner: "builder-1", branch: `so/${taskId}`, worktree: `/pool/${taskId}`, route: authority.stamp, now: at });
  store.stampRun(run, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: head });
  storeEvidence(store, root, run, "terminal-diff", "terminal-diff.patch", Buffer.from(PATCH), "git diff (exit 0)", at, { captureStatus: "ok" });
  storeEvidence(store, root, run, "check-log", "check.txt", Buffer.from(exit === 0 ? "1 passed" : "1 failed"), "npm test", at, { captureStatus: "ok" });
  store.recordOutcomeFacts(run, { headRevision: head, handoff: "Prepared candidate checked out; no agent ran." });
  store.finishRun(run, { outcome: "no-change", reason: "handoff", committed: false, now: at });
  store.setTaskState(taskId, "done", at);
  sealVerificationReceipt(store, root, run, receiptHead, store.liveVerifyCommand(REPO)!, { configured: true, ran: true, exitCode: exit }, at);
  return run;
}

/** A built first attempt at HEAD, then `task regate`'s rerun scope naming HEAD as its prepared candidate, then its rerun. */
function regated(taskId: string, exit = 0, receiptHead = HEAD): number {
  fileTask(taskId);
  finishedBuild(taskId);
  const at = now();
  const proposed = propose(store, { taskId, goal: "Reject payouts above the limit", acceptance: [{ id: "c1", statement: "Oversized payouts are rejected", how: null, evidence: ["check"] }], candidate: HEAD, now: at });
  expect(approve(store, taskId, "alex", at, proposed.digest, token).ok).toBe(true);
  return rerunAtHead(taskId, exit, HEAD, receiptHead);
}

describe("a regate's passing check gets the review a fresh build would", () => {
  const rows = (run: number) => store.handle.prepare("SELECT state, request FROM build_review WHERE run = ?").all(run);

  test("`task regate` promises the review only while the project's switch is on", async () => {
    const regate = async (id: string, json: boolean) => {
      fileTask(id);
      const run = finishedBuild(id, 1);
      store.saveProofVerdict(run, "refuted", ["the repository's approved verification command exited 1"], now(), []);
      const lines: string[] = [];
      const code = await runOperate("task", ["regate", id, "--as", "alex", "--token", token, ...(json ? ["--json"] : [])], line => lines.push(line), { databaseFile: db, now: now() });
      expect(code).toBe(0);
      return { run, out: lines.join("\n") };
    };
    for (const on of [true, false]) {
      store.setReviewSwitch(REPO, on, "alex", now());
      const { run, out } = await regate(`regate-json-${on}`, true);
      expect(JSON.parse(out)).toMatchObject({ ok: true, run, head: HEAD, review: on ? "on" : "off" });
      const words = (await regate(`regate-text-${on}`, false)).out;
      expect(words.includes("Automatic review is off for this project, so no review follows.")).toBe(!on);
      expect(words.includes("the automatic review follows")).toBe(on);
    }
  });

  test("one pending review per regate run, and the reviewer pass runs it", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    const run = regated("regate");
    maybeRequestAutoReview(store, REPO, run, false, true, now(), root);
    maybeRequestAutoReview(store, REPO, run, false, true, now(), root);
    expect(rows(run)).toHaveLength(1);
    expect(rows(run)[0]).toMatchObject({ state: "pending", request: expect.any(Number) });
    expect(store.openReviewRequests()).toHaveLength(1);

    const reports = await pass(reviewer([]));
    expect(reports).toEqual([{ run, outcome: "reviewed", detail: "0 findings, 0 high" }]);
    expect(reviewers("regate")).toHaveLength(1);
    expect(reviewers("regate")[0]).toMatchObject({ parentRun: run });
  });

  test.each([
    ["review off", (id: string) => { store.setReviewSwitch(REPO, false, "alex", now()); return regated(id); }],
    ["the rerun's check failed", (id: string) => regated(id, 1)],
    ["a first prepared candidate, not a rerun", (id: string) => { fileCandidateTask(id); return rerunAtHead(id); }],
    ["a rerun under the current scope that ends on another commit than the candidate", (id: string) => {
      fileCandidateTask(id);
      rerunAtHead(id, 0, BASE);
      return rerunAtHead(id, 0, BASE);
    }],
    ["a regate whose passing receipt names another commit", (id: string) => regated(id, 0, BASE)],
    ["a nightly check's rerun", (id: string) => {
      fileCandidateTask(id);
      finishedBuild(id);
      store.handle.prepare("INSERT INTO nightly_check (repo, sha, task, at) VALUES (?, ?, ?, ?)").run(REPO, HEAD, id, now().toISOString());
      return rerunAtHead(id);
    }],
    ["a release task's rerun", (id: string) => {
      fileCandidateTask(id);
      finishedBuild(id);
      // Only the carry row's task matters to releaseTaskRef; its authority's own fixture is beside the point.
      store.handle.exec("PRAGMA foreign_keys = OFF");
      store.handle.prepare("INSERT INTO release_carry (authority, task_id, scope_digest, request_id, from_sha, to_sha, to_tree, artifact_digest, commits_json, changed_lines, files, churn, runtime, proved_at) VALUES (999, ?, '', '', ?, ?, '', '', '[]', 0, 0, 0, '', ?)")
        .run(id, BASE, HEAD, now().toISOString());
      store.handle.exec("PRAGMA foreign_keys = ON");
      return rerunAtHead(id);
    }],
  ])("%s: no review is queued", (_name, setup) => {
    if (!_name.startsWith("review off")) store.setReviewSwitch(REPO, true, "alex", now());
    const run = setup("no-review");
    maybeRequestAutoReview(store, REPO, run, false, true, now(), root);
    expect(rows(run)).toEqual([]);
    expect(store.openReviewRequests()).toEqual([]);
  });
});

describe("HIGH findings (c2)", () => {
  const high: BuildFinding = { severity: "HIGH", file: "src/payouts.ts", line: 1, scenario: "A payout of 101 is accepted because the limit is never checked." };

  test("a HIGH sends the task back with the finding in its notes; a HIGH on the revision sends it back once more; a HIGH on the third review goes to the person", async () => {
    signHandsOff();
    fileTask("work");
    const first = finishedBuild("work");
    maybeRequestAutoReview(store, REPO, first, true, false, now(), root);
    const reports = await pass(reviewer([high, { severity: "LOW", file: "src/payouts.ts", line: 1, scenario: "The limit is a bare number without a name for its unit." }]));
    const revision = buildReviewOf(store, first)!.sentBackAs!;
    expect(revision).toBeTruthy();
    expect(reports).toEqual([{ run: first, outcome: "sent-back", detail: `2 findings, 1 high; sent back as ${revision}` }]);
    // The existing revise path: a revision of the same family, its note the HIGH finding.
    const notes = store.allDiffComments(first);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ consumedBy: revision, note: revisionNoteOf([high]) });
    expect(notes[0]!.note).toContain("src/payouts.ts:1 — A payout of 101 is accepted");
    expect(store.revisionSourceOf(store.lookupRef(revision)!.id)).toMatchObject({ sourceRun: first, sourceTask: "work" });
    // Filed under the hands-off mode: approved without waiting.
    expect(store.getScope(revision)).toMatchObject({ approvedBy: "alex" });
    expect(assignment("work")).toMatchObject({ activeTaskId: revision });

    // Round 2: a HIGH still open sends it back a second (last) time (AUTO_SEND_BACKS).
    const second = finishedBuild(revision);
    maybeRequestAutoReview(store, REPO, second, true, false, now(), root);
    const again = await pass(reviewer([high]));
    const third = buildReviewOf(store, second)!.sentBackAs!;
    expect(third).toBeTruthy();
    expect(again).toEqual([{ run: second, outcome: "sent-back", detail: `1 finding, 1 high; sent back as ${third}` }]);
    expect(followUpTasks()).toEqual([]);

    // Round 3: no send-backs left; the HIGH goes to the person.
    const last = finishedBuild(third);
    maybeRequestAutoReview(store, REPO, last, true, false, now(), root);
    const final = await pass(reviewer([high]));
    expect(final).toEqual([{ run: last, outcome: "reviewed", detail: "1 finding, 1 high" }]);
    expect(buildReviewOf(store, last)).toMatchObject({ state: "reviewed", sentBackAs: null, high: [high], followUpTask: null });
    expect(store.revisionsFromRun(last)).toEqual([]);
    expect(followUpTasks()).toEqual([]);
    const current = assignment("work");
    expect(current).toMatchObject({ state: "ready-to-check", activeTaskId: third, handoff: { kind: "result" } });
    expect(current.attention).toContain(`Review: HIGH src/payouts.ts:1 — ${high.scenario}`);
  });

  test.each([
    ["HIGH", "Any signed-in user can raise the payout limit without approval."],
    ["MEDIUM", "An existing restore path deletes all saved payouts."],
    ["LOW", "An older publish path skips the required check."],
  ] as const)("a protected risk reported as %s on the last review goes to the person, and the LOW beside it stays on the result", async (severity, scenario) => {
    const { second: round2 } = await revisionOfSendBack();
    // Round 2 still has a HIGH: the second (last) automatic send-back.
    await pass(reviewer([{ severity: "HIGH", file: "src/payouts.ts", line: 1, scenario: "A payout of 101 is accepted because the limit is never checked." }]));
    const revision = buildReviewOf(store, round2)!.sentBackAs!;
    const second = finishedBuild(revision);
    maybeRequestAutoReview(store, REPO, second, true, false, now(), root);
    const security: BuildFinding = { severity: "HIGH", file: "src/payouts.ts", line: 1, scenario };
    const low: BuildFinding = { severity: "LOW", file: "src/payouts.ts", line: 1, scenario: "The limit has no unit in its name." };
    const reports = await pass(reviewer([severity === "HIGH" ? security : { ...security, severity, invariantClass: "trust-boundary" }, low]));
    expect(reports).toEqual([{ run: second, outcome: "reviewed", detail: "2 findings, 1 high" }]);
    expect(followUpTasks()).toEqual([]);
    expect(store.revisionsFromRun(second)).toEqual([]);
    expect(buildReviewOf(store, second)).toMatchObject({ sentBackAs: null, high: [security], followUps: [low], followUpTask: null });
    const current = assignment("work");
    expect(current).toMatchObject({ state: "ready-to-check", activeTaskId: revision });
    expect(current.attention).toContain(`Review: HIGH src/payouts.ts:1 — ${security.scenario}`);
    expect(current.readiness?.blockers.map(one => one.key)).toContain("high");
    expect(findingsOfTask(store, revision).find(one => one.summary === low.scenario)).toMatchObject({ followUpTask: null });
  });

  test("the revision note keeps detail within the shared revise-note limit", () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ ...high, line: index + 1, scenario: `${"x".repeat(150)} ${index}.` }));
    const note = revisionNoteOf(many);
    expect(note.length).toBeLessThanOrEqual(TEXT_LIMITS.note);
    expect(validateNote(note).ok).toBe(true);
    expect(note.endsWith("…")).toBe(true);
  });
});

describe("task show's runs (nine2)", () => {
  test("a build is said as the task's attempt with its id, counted oldest first with scouts and repairs; other runs by id", () => {
    const runs = [{ id: 12, role: "reviewer" }, { id: 9, role: "repair" }, { id: 7, role: "builder" }, { id: 4, role: "builder" }, { id: 2, role: "planner" }];
    expect(runWords(runs, 4)).toBe("attempt 1 (build #4)");
    expect(runWords(runs, 7)).toBe("attempt 2 (build #7)");
    expect(runWords(runs, 9)).toBe("attempt 3 (build #9)");
    expect(runWords(runs, 12)).toBe("build #12");
    expect(runWords(runs, 2)).toBe("build #2");
  });
});

describe("MEDIUM and LOW never block (c3)", () => {
  test("they reach the person as suggested follow-ups on task show, assignment show --json and the result page", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work");
    const run = finishedBuild("work");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const medium: BuildFinding = { severity: "MEDIUM", file: "src/payouts.ts", line: 1, scenario: "A negative payout passes the limit check." };
    const low: BuildFinding = { severity: "LOW", file: "src/payouts.ts", line: 1, scenario: "The limit has no unit in its name." };
    const reports = await pass(reviewer([medium, low]));
    const [followUp] = followUpTasks();
    expect(followUp).toBeTruthy();
    expect(reports).toEqual([{ run, outcome: "reviewed", detail: `2 findings, 0 high; follow-up ${followUp}` }]);
    expect(store.revisionsFromRun(run)).toEqual([]);
    // Clean first round files one unapproved plan-first follow-up task.
    expect(followUpTasks()).toEqual([followUp]);
    expect(store.lookupRef(followUp!)).toMatchObject({ repo: REPO, plan: "requested" });
    expect(store.getScope(followUp!)?.approvedBy).toBeNull();
    expect(assignment("work")).toMatchObject({ state: "ready-to-check", review: { followUps: [medium, low], high: [], followUpTask: followUp } });
    store.close();

    const cli = async (command: string, args: string[], json = true) => {
      const lines: string[] = [];
      await runOperate(command, [...args, ...(json ? ["--json"] : [])], line => lines.push(line), { databaseFile: db, now: now() });
      return lines.join("\n");
    };
    expect(JSON.parse(await cli("task", ["show", "work"]))).toMatchObject({ automaticReview: { state: "reviewed", followUps: [medium, low] } });
    expect(await cli("task", ["show", "work"], false)).toContain(`suggested follow-up: MEDIUM src/payouts.ts:1 — ${medium.scenario}`);
    // Its runs said as everywhere else: the build as the task's attempt, its id beside it; the review by its id alone.
    const shown = await cli("task", ["show", "work"], false);
    expect(shown).toContain(`  attempt 1 (build #${run})  builder`);
    expect(shown).not.toMatch(/^ {2}build #\d+ {2}builder/m);
    expect(JSON.parse(await cli("assignment", ["show", "work"]))).toMatchObject({ result: { state: "ready-to-check", review: { followUps: [medium, low] } } });
    expect(JSON.parse(await cli("task", ["review", String(run)]))).toMatchObject({ ok: true, review: { followUps: [medium, low] } });
    store = openStore(db);

    const server: Server = createDecisionServer({ store, evidenceRoot: root, repo: REPO });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (address === null || typeof address !== "object") throw new Error("listen");
      const base = `http://127.0.0.1:${address.port}`;
      const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token }), redirect: "manual" });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const html = await (await fetch(`${base}/r/${run}`, { headers: { cookie } })).text();
      expect(html).toContain('data-review-followups="2"');
      expect(html).toContain("A negative payout passes the limit check.");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  const race: BuildFinding = { severity: "MEDIUM", file: "src/payouts.ts", line: 1, scenario: "Two payouts in the same instant can both pass the limit check." };
  const low: BuildFinding = { severity: "LOW", file: "src/payouts.ts", line: 2, scenario: "The limit has no unit in its name." };

  test("on the revision of the one send-back they file exactly one plan-first, unapproved follow-up and the result moves on to Ready", async () => {
    store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
    const { first, revision, second } = await revisionOfSendBack();
    await pass(reviewer([race, low]));
    const reports = await pass(reviewer([race, low]));
    const filed = followUpTasks();
    expect(filed).toHaveLength(1);
    const followUp = filed[0]!;
    expect(reports).toEqual([{ run: second, outcome: "reviewed", detail: `2 findings, 0 high; follow-up ${followUp}` }]);
    // Same project, planning required, not approved even under the hands-off mode that approved the revision.
    expect(store.lookupRef(followUp)).toMatchObject({ repo: REPO, plan: "requested" });
    const scope = store.getScope(followUp)!;
    expect(scope.approvedBy).toBeNull();
    expect(scope.goal).toContain(`MEDIUM src/payouts.ts:1 — ${race.scenario}`);
    expect(scope.goal).not.toContain(low.scenario);
    backfillReviewFindings(store, now());
    expect(findingsOfTask(store, revision).find(one => one.summary === low.scenario)).toMatchObject({ followUpTask: null });
    expect(buildReviewLines(buildReviewOf(store, second))[0]).not.toContain("2 suggested follow-ups filed");
    // No second send-back; the review names the follow-up.
    expect(store.revisionsFromRun(second)).toEqual([]);
    expect(buildReviewOf(store, first)!.followUpTask).toBeNull();
    expect(buildReviewOf(store, second)).toMatchObject({ state: "reviewed", sentBackAs: null, followUps: [race, low], followUpTask: followUp });
    const current = assignment("work");
    expect(current).toMatchObject({ state: "ready-to-check", activeTaskId: revision });
    // Round 1's protected payout HIGH moved to proposed-close and requires person closure; once closed, MEDIUM/LOW never block.
    const round1High = findingsOfTask(store, revision).find(one => one.tier === "blocker")!;
    expect(round1High).toMatchObject({ state: "accepted", closureState: "proposed-close", invariantClass: "trust-boundary" });
    expect(closeFinding(store, {
      id: round1High.id,
      expectedRound: round1High.rounds,
      runId: second,
      head: current.receipt!.head!,
      scopeDigest: current.receipt!.scopeDigest!,
      by: "alex",
      note: "Verified payout limit fix",
    }, now())).toEqual({ ok: true });
    expect(assignment("work").readiness?.blockers.map(one => one.key) ?? []).not.toContain("high");
    const brief = reviewBrief("Cap payouts", null, PATCH, [], "", null, {
      priorClosedFindings: findingsOfTask(store, revision).filter(one => one.state === "closed"),
    });
    expect(brief).toContain("Verified payout limit fix");
    expect(brief).toContain("101 is accepted");
    expect(brief).toContain("introduced or worsened");
    expect(brief).toContain("even if pre-existing");
  });

  test("filing is idempotent across runs and revisions in a family", async () => {
    const { first, revision, second } = await revisionOfSendBack();
    await pass(reviewer([race]));
    const [followUp] = followUpTasks();
    expect(fileReviewFollowUp(store, { run: second, taskId: revision, repo: REPO, findings: [race, low] }, now())).toBe(followUp);
    expect(followUp).toBeTruthy();
    expect(fileReviewFollowUp(store, { run: first, taskId: "work", repo: REPO, findings: [race] }, now())).toBe(followUp);
    expect(followUpTasks()).toEqual([followUp]);
  });

  test("a review follow-up never spawns a follow-up of itself: after its send-backs its findings fold into the chain's original parent", async () => {
    store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
    const { revision } = await revisionOfSendBack();
    await pass(reviewer([race]));
    await pass(reviewer([race]));
    const [followUp] = followUpTasks();
    expect(approve(store, followUp!, "alex", now(), store.getScope(followUp!)!.digest, token).ok).toBe(true);
    const built = finishedBuild(followUp!);
    maybeRequestAutoReview(store, REPO, built, true, false, now(), root);
    await pass(reviewer([{ severity: "HIGH", file: "src/payouts.ts", line: 3, scenario: "The race fix drops the second payout silently." }]));
    const sentBack = buildReviewOf(store, built)!.sentBackAs!;
    const rebuilt = finishedBuild(sentBack);
    maybeRequestAutoReview(store, REPO, rebuilt, true, false, now(), root);
    await pass(reviewer([low]));
    expect(await pass(reviewer([low]))).toEqual([{ run: rebuilt, outcome: "reviewed", detail: "1 finding, 0 high" }]);
    expect(followUpTasks()).toEqual([followUp]);
    expect(buildReviewOf(store, rebuilt)).toMatchObject({ followUps: [low], followUpTask: null, followUpFolded: true });
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = 'review-follow-up-folded'").all(rebuilt).map(row => row["outcome"])).toEqual([revision]);
  });

  test("an Add tests follow-up never spawns a follow-up of itself either: its revision's findings fold into the result it tests", async () => {
    store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
    signHandsOff();
    fileTask("work");
    const first = finishedBuild("work");
    const tests = fileAddTestsTask(store, root, { runId: first, actor: "alex", filedVia: "cli" }, now());
    if (!tests.ok) throw new Error(tests.message);
    expect(approve(store, tests.id, "alex", now(), store.getScope(tests.id)!.digest, token).ok).toBe(true);
    const built = finishedBuild(tests.id);
    maybeRequestAutoReview(store, REPO, built, true, false, now(), root);
    await pass(reviewer([{ severity: "HIGH", file: "src/payouts.ts", line: 3, scenario: "The new test never asserts the rejection." }]));
    const sentBack = buildReviewOf(store, built)!.sentBackAs!;
    expect(sentBack).not.toBeNull();
    const rebuilt = finishedBuild(sentBack);
    maybeRequestAutoReview(store, REPO, rebuilt, true, false, now(), root);
    await pass(reviewer([race]));
    expect(await pass(reviewer([race]))).toEqual([{ run: rebuilt, outcome: "reviewed", detail: "1 finding, 0 high" }]);
    expect(followUpTasks()).toEqual([]);
    expect(buildReviewOf(store, rebuilt)).toMatchObject({ followUps: [race], followUpTask: null, followUpFolded: true });
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE run_id = ? AND action = 'review-follow-up-folded'").all(rebuilt).map(row => row["outcome"])).toEqual(["work"]);
  });

  test("a refused filing never fails the review: it settles reviewed with its findings shown", async () => {
    store.setPhaseTierAlternate("installation", "plan", "routine", "codex", "gpt-5.4", "alex", now());
    const { second } = await revisionOfSendBack();
    store.handle.exec("CREATE TEMP TRIGGER refuse_follow_up BEFORE INSERT ON action_ledger WHEN NEW.action = 'review-follow-up' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await pass(reviewer([race]));
    expect(await pass(reviewer([race]))).toEqual([{ run: second, outcome: "reviewed", detail: "1 finding, 0 high" }]);
    // The refusal rolled back only itself: no task, and the review stands.
    expect(followUpTasks()).toEqual([]);
    expect(buildReviewOf(store, second)).toMatchObject({ state: "reviewed", followUps: [race], followUpTask: null });
    expect(assignment("work")).toMatchObject({ state: "ready-to-check" });
  });

  test("adoptReviewHost settles through the same path and files the follow-up task", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("adopted-work");
    const sourceRun = finishedBuild("adopted-work");
    maybeRequestAutoReview(store, REPO, sourceRun, true, false, now(), root);
    const request = store.openReviewRequests()[0]!;
    const admitted = store.admitReview(request.id, { runner: "builder-1", token: "tok-builder-1", provider: "claude", model: "opus" }, now());
    if (!admitted.ok) throw new Error(admitted.reason);
    store.handle.prepare("UPDATE build_review SET reviewer_run = ? WHERE run = ?").run(admitted.reviewerRunId, sourceRun);

    const reviewerRun = store.getRun(admitted.reviewerRunId)!;
    const hostDir = createRunHostDir(dir, reviewerRun.id);
    const spec = writeRunHostSpec({
      v: 1,
      runId: reviewerRun.id,
      runtimeDist: dir,
      hostDir,
      transport: "plain",
      file: process.execPath,
      args: [],
      env: {},
      secretEnv: [],
      owner: "reviewer",
    });
    const record: RunHostRecord = {
      v: 1,
      runId: reviewerRun.id,
      hostDir,
      specPath: spec.specPath,
      specDigest: spec.digest,
      runtimeDist: dir,
      pid: fakePid(9),
      started: "fixture",
      role: "reviewer",
      provider: reviewerRun.provider,
      model: reviewerRun.model,
      taskRef: reviewerRun.taskRef,
      taskId: "adopted-work",
      leaseId: reviewerRun.leaseId,
      branch: null,
      worktree: null,
      phase: "review",
      lastSeq: 0,
      createdAt: now().toISOString(),
    };
    writeRunHostRecord(dir, record);
    const exitRecord: RunHostExitRecord = {
      v: 1,
      runId: reviewerRun.id,
      hostPid: record.pid,
      hostStarted: record.started,
      specDigest: spec.digest,
      code: 0,
      timedOut: false,
      notFound: false,
      stopped: false,
      stoppedByPlane: false,
      stdout: JSON.stringify({ structured_output: { version: 1, findings: [race, low] }, session_id: "adopted-rev-1" }),
      stderr: "",
      sessionId: "adopted-rev-1",
      lastSeq: 0,
      egressCounts: null,
      finishedAt: now().toISOString(),
      error: null,
    };
    writeFileSync(runHostExitPath(hostDir), JSON.stringify(exitRecord), { mode: 0o600 });

    const report = await adoptReviewHost(store, {
      record,
      context: {
        v: 1,
        runId: reviewerRun.id,
        role: "reviewer",
        taskId: "adopted-work",
        taskRef: reviewerRun.taskRef,
        leaseId: reviewerRun.leaseId,
        runner: "builder-1",
        provider: reviewerRun.provider,
        model: reviewerRun.model,
        branch: null,
        worktree: null,
        baseRevision: null,
        reviewer: { requestId: request.id, sourceRunId: sourceRun, evidenceRoot: root },
      },
    }, { runner: "builder-1", token: "tok-builder-1", root, clock: now });

    const [followUp] = followUpTasks();
    expect(followUp).toBeTruthy();
    expect(report).toEqual({ run: sourceRun, outcome: "reviewed", detail: `2 findings, 0 high; follow-up ${followUp}` });
    expect(buildReviewOf(store, sourceRun)).toMatchObject({ state: "reviewed", sentBackAs: null, followUps: [race, low], followUpTask: followUp });
    expect(store.lookupRef(followUp!)).toMatchObject({ repo: REPO, plan: "requested" });
    expect(store.getScope(followUp!)?.approvedBy).toBeNull();
  });

  test("recursion guard: automatic-review follow-up tasks (and their revisions) never auto-spawn grandchild follow-ups", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("root-work");
    const rootRun = finishedBuild("root-work");
    maybeRequestAutoReview(store, REPO, rootRun, true, false, now(), root);
    await pass(reviewer([race]));
    const [followUp] = followUpTasks();
    expect(followUp).toBeTruthy();

    // Approve, build, and review the follow-up task itself: MEDIUM/LOW must not spawn a grandchild follow-up.
    const scope = store.getScope(followUp!)!;
    expect(approve(store, followUp!, "alex", now(), scope.digest, token).ok).toBe(true);
    const childRun = finishedBuild(followUp!);
    maybeRequestAutoReview(store, REPO, childRun, true, false, now(), root);
    const childReport = await pass(reviewer([low]));
    expect(childReport).toEqual([{ run: childRun, outcome: "reviewed", detail: "1 finding, 0 high" }]);
    expect(followUpTasks()).toEqual([followUp]);
    expect(buildReviewOf(store, childRun)).toMatchObject({ state: "reviewed", followUps: [low], followUpTask: null });

    // Even a revision in that follow-up task's family must not spawn a grandchild follow-up.
    store.createTask({ id: "follow-up-rev", title: "Revision of follow-up" }, now());
    const revRef = store.refFor("built-in", "follow-up-rev").id;
    store.placeTask(revRef, REPO);
    store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run(followUp!, revRef);
    propose(store, { taskId: "follow-up-rev", goal: "Revise follow-up", acceptance: [{ id: "c1", statement: "Done", how: null, evidence: ["check"] }], now: now() });
    expect(approve(store, "follow-up-rev", "alex", now(), store.getScope("follow-up-rev")!.digest, token).ok).toBe(true);
    const revRun = finishedBuild("follow-up-rev");
    expect(fileReviewFollowUp(store, { run: revRun, taskId: "follow-up-rev", repo: REPO, findings: [low] }, now())).toBeNull();
    expect(followUpTasks()).toEqual([followUp]);
  });
});

test("a resumed review counts only distinct completed parts from this input", () => {
  fileTask("repeat");
  const id = finishedBuild("repeat");
  let sequence = 0;
  const part = (capture: string) => storeEvidence(store, root, id, capture.endsWith(".json") ? "structured-output" : "terminal-diff",
    "attempt-" + ++sequence, Buffer.from(capture), capture, now(), { captureStatus: "ok" });
  part("review-part-0001.patch");
  part("review-part-0001.patch");
  part("review-part-0002.patch");
  part("review-part-0003.patch");
  part("review-part-result-0001.json");
  part("review-part-result-0001.json");
  part("review-part-result-0099.json");
  expect(reviewPartOf(store, id)).toBe("part 2 of 3");
  part("review-part-result-0002.json");
  part("review-part-result-0003.json");
  expect(reviewPartOf(store, id)).toBe("part 3 of 3");
});

describe("a failed review never blocks (c4)", () => {
  test("transport loss preserves the review checkout until the live reviewer stops", async () => {
    fileTask("work");
    const run = finishedBuild("work");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    let live: ReturnType<typeof childHosts> | undefined;
    let preserved = false;
    let checkout = "";
    vi.spyOn(gateway, "invokeAgent").mockImplementationOnce(async (_, id, _spec, _turn, options) => {
      checkout = options.cwd!;
      live = childHosts(store, id, dir, now());
      live.install(id, "alive");
      const supervise = vi.mocked(hosts.superviseRunHost).getMockImplementation()!;
      vi.mocked(hosts.superviseRunHost).mockImplementationOnce((...params) => {
        preserved = existsSync(checkout) && store.getRun(id)?.outcome === null;
        return supervise(...params);
      });
      throw Error("review transport lost");
    });
    await buildReviewPass(store, { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now,
      agent: reviewer([]), hostProbe: { exists: pid => live?.live.has(pid) ? "present" : "absent", start: () => "fixture" } });
    expect(live?.live.size).toBe(0);
    expect(preserved).toBe(true);
    expect(existsSync(checkout)).toBe(false);
    expect(reviewers("work")[0]?.reason).toBe("interrupted");
  });

  const cases: [string, () => Partial<typeof OK>, RegExp][] = [
    ["the reviewer exits with an error", () => ({ code: 1, stdout: JSON.stringify({ result: "Rate limited.", is_error: true, session_id: "review-error" }) }), /exited with code 1/],
    ["the reviewer times out", () => ({ code: 143, timedOut: true }), /timed out/],
    ["the reviewer's reply is unusable", () => ({ stdout: JSON.stringify({ structured_output: { version: 1, findings: [{ severity: "CRITICAL", file: "x", line: 1, scenario: "y" }] } }) }), /unusable/],
  ];
  for (const [name, reply, words] of cases) {
    test(`${name}: the result reaches the person marked not reviewed`, async () => {
      store.setReviewSwitch(REPO, true, "alex", now());
      fileTask("work");
      const run = finishedBuild("work");
      maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
      const reports = await pass(reviewer(reply));
      expect(reports).toMatchObject([{ run, outcome: "not-reviewed", detail: expect.stringMatching(words) }]);
      expect(reviewers("work")).toHaveLength(1);
      expect(reviewers("work")[0]!.outcome).not.toBeNull();
      expect(store.revisionsFromRun(run)).toEqual([]);
      const current = assignment("work");
      expect(current).toMatchObject({ state: "ready-to-check", handoff: { kind: "result" }, review: { state: "not-reviewed" } });
      expect(current.attention.some(one => one.startsWith("Not reviewed:"))).toBe(true);
      // Never retried.
      expect(await pass(reviewer([]))).toEqual([]);
      expect(reviewers("work")).toHaveLength(1);
    });
  }

  test("orphan cleanup keeps the held review checkout and its marker even without a run", async () => {
    const path = join(dir, "review-worktrees", "review-999-01234567");
    mkdirSync(path, { recursive: true });
    writeFileSync(path + HANDOFF_HOLD, "");
    await pass(reviewer([]));
    expect([path, path + HANDOFF_HOLD].map(file => existsSync(file))).toEqual([true, true]);
  });

  test("a review interrupted mid-run settles as not reviewed on the next pass", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work");
    const run = finishedBuild("work");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const request = store.openReviewRequests()[0]!;
    const admitted = store.admitReview(request.id, { runner: "builder-1", token: "tok-builder-1", provider: "claude", model: "opus" }, now());
    if (!admitted.ok) throw new Error(admitted.reason);
    store.handle.prepare("UPDATE build_review SET reviewer_run = ? WHERE run = ?").run(admitted.reviewerRunId, run);
    const id = admitted.reviewerRunId;
    const access = { principal: "operator" as const, repos: [REPO] };
    const read = (time: Date) => stepCardsOf({ store, family: store.taskFamilyOf("work", null, true)!, now: time, access, evidenceRoot: root });
    expect(read(now()).liveRun).toBe(id);
    const missing = runActivityOf(store, { id, runner: "missing", startedAt: now().toISOString() }, now());
    expect(missing.worker).toBe("offline");
    const later = new Date(now().getTime() + DEFAULT_LIVENESS_MS);
    const offline = read(later);
    expect(offline.liveRun).toBeNull();
    expect(offline.steer).toBeUndefined();
    expect(offline.headline).toBe("Waiting");
    expect(agentsLiveOf(store, later, { canSee: r => r.id === id, localRunner: "builder-1" })).toEqual([]);
    expect(offline.cards?.find(card => card.key === "review")).toMatchObject({ state: "stuck", sentence: expect.stringMatching(/offline.*recover/i) });
    expect(assignmentOf(store, "work", later, access, root)?.detail).toMatch(/offline.*recover/i);
    expect(store.getRun(id)?.outcome).toBeNull();
    store.finishRun(admitted.reviewerRunId, { outcome: "failed", reason: "interrupted", now: now() });
    expect(await pass(reviewer([]))).toEqual([]);
    expect(buildReviewOf(store, run)).toMatchObject({ state: "not-reviewed", reason: "the review was interrupted" });
    expect(assignment("work").state).toBe("ready-to-check");
  });
});

describe("the reply parser", () => {
  test("accepts graded findings and refuses anything else whole", () => {
    expect(parseBuildFindings('{"version":1,"findings":[]}')).toEqual({ ok: true, findings: [] });
    expect(parseBuildFindings('```json\n{"version":1,"findings":[{"severity":"LOW","file":"a.ts","line":3,"scenario":"one\\nline"}]}\n```'))
      .toEqual({ ok: true, findings: [{ severity: "LOW", file: "a.ts", line: 3, scenario: "one line" }] });
    for (const bad of ["not json", '{"version":2,"findings":[]}', '{"version":1}', '{"version":1,"findings":[{"severity":"HIGH","file":"a.ts","line":0,"scenario":"x"}]}',
      '{"version":1,"findings":[{"severity":"HIGH","file":"","line":1,"scenario":"x"}]}', '{"version":1,"findings":[{"severity":"HIGH","file":"a.ts","line":1,"scenario":""}]}']) {
      expect(parseBuildFindings(bad).ok).toBe(false);
    }
  });
});

describe("reviewer diff hygiene (#9)", () => {
  const fileDiff = (path: string, body: string) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,1 +1,2 @@", body, ""].join("\n");

  test("skips lockfiles, minified assets, and snapshots before splitting by the 256 KB budget and lists them by filename", () => {
    const hugeLock = `+${"lock-entry ".repeat(30_000)}`;
    const raw = [
      fileDiff("package-lock.json", hugeLock),
      fileDiff("pnpm-lock.yaml", "+packages:\n+  a: 1"),
      fileDiff("yarn.lock", "+pkg@1.0.0:"),
      fileDiff("Cargo.lock", "+name = \"demo\""),
      fileDiff("ios/Toolroll.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved", "+{\"pins\":[]}"),
      fileDiff("public/vendor.min.js", "+!function(){return 1}()"),
      fileDiff("public/site.min.css", "+body{margin:0}"),
      fileDiff("src/__snapshots__/card.test.ts.snap", "+exports[`card`] = `<div/>`;"),
      fileDiff("src/payouts.ts", "+export const limit = 100;"),
    ].join("");

    const split = splitReviewDiff(raw);
    expect(split.parts).toHaveLength(1);
    expect(split.skipped).toEqual([
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "Cargo.lock",
      "ios/Toolroll.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved",
      "public/vendor.min.js",
      "public/site.min.css",
      "src/__snapshots__/card.test.ts.snap",
    ]);
    const kept = split.parts.join("");
    expect(kept).toContain("+export const limit = 100;");
    expect(kept).not.toContain("lock-entry");
    expect(kept).not.toContain("!function()");
    expect(kept).not.toContain("exports[`card`]");
  });

  test("buildReviewPass omits lockfiles from the inlined diff, names them in the brief, and sets 5m cache TTL for Claude", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("lock-heavy");
    const mixed = [
      fileDiff("package-lock.json", "+  \"lockfileVersion\": 3"),
      fileDiff("public/app.min.css", "+.a{color:red}"),
      PATCH,
    ].join("");
    const run = finishedBuild("lock-heavy", 0, mixed);
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);

    let seenBrief = "";
    let seenEnv: Record<string, string> | undefined;
    const reports = await pass(async (_file, args, options) => {
      options?.onSpawn?.(fakePid(99));
      seenBrief = args[args.indexOf("-p") + 1] ?? "";
      seenEnv = options?.env;
      const invariants = invariantsFromBrief(args, options?.stdin);
      return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [], invariants }, session_id: "review-hygiene" }) };
    });
    expect(reports).toEqual([{ run, outcome: "reviewed", detail: "0 findings, 0 high" }]);
    expect(seenBrief).toContain("Omitted from inlined diff");
    expect(seenBrief).toContain("package-lock.json, public/app.min.css");
    expect(seenBrief).not.toContain("lockfileVersion");
    expect(seenBrief).not.toContain(".a{color:red}");
    expect(seenBrief).toContain("+export const limit = 100;");
    // Static review instructions appear before the per-task diff.
    expect(seenBrief.indexOf("Find real defects")).toBeLessThan(seenBrief.indexOf("Task:"));
    expect(seenEnv).toMatchObject({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });
  });
});

describe("review slot budget (startReviewSlots)", () => {
  test("a writer arriving after the probe leaves admission queued for exactly one review next beat", async () => {
    fileTask("waiting");
    const run = finishedBuild("waiting");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const reports: BuildReviewReport[] = [];
    const slots = startReviewSlots(store, { onReport: report => reports.push(report) });
    const opts = { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent: reviewer([]) };
    const other = openStore(db);
    try {
      await awaitWriter(store);
      other.handle.exec("BEGIN IMMEDIATE");
      expect(slots.start(opts)).toBe(0);
      expect(store.openReviewRequests().map(one => one.run)).toEqual([run]);
      expect(reviewers("waiting")).toHaveLength(0);
    } finally { other.close(); }
    expect(slots.start(opts)).toBe(1);
    await slots.drain();
    expect(slots.start(opts)).toBe(0);
    expect(reports.map(one => one.outcome)).toEqual(["reviewed"]);
    expect(reviewers("waiting")).toHaveLength(1);
  });

  test("only the owning project tries to settle an interrupted review and retries after contention", async () => {
    fileTask("old");
    const run = finishedBuild("old");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    store.consumeReviewRequest(store.openReviewRequests()[0]!.id, "interrupted", now());
    const slots = startReviewSlots(store);
    const opts = { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now };
    const other = openStore(db);
    try {
      await awaitWriter(store);
      other.handle.exec("BEGIN IMMEDIATE");
      expect(slots.start({ ...opts, repos: [join(root, "other")] })).toBe(0);
      expect(writerRecentlyBusy(store, Infinity)).toBe(false);
      expect(slots.start(opts)).toBe(0);
      expect(buildReviewOf(store, run)?.state).toBe("pending");
    } finally { other.close(); }
    expect(slots.start(opts)).toBe(0);
    expect(buildReviewOf(store, run)?.state).toBe("not-reviewed");
  });

  test("a busy admission stops the queue and restores the shared connection's wait", async () => {
    for (const id of ["first", "next"]) {
      fileTask(id);
      maybeRequestAutoReview(store, REPO, finishedBuild(id), true, false, now(), root);
    }
    const slots = startReviewSlots(store);
    const opts = { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent: reviewer([]) };
    const timeout = () => Number(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"]);
    const normal = timeout();
    let during = normal;
    vi.spyOn(store, "admitReview").mockImplementationOnce(() => {
      during = timeout();
      throw Object.assign(new Error("busy"), { errcode: 5 });
    });
    const started = slots.start(opts);
    await slots.drain();
    expect(started).toBe(0);
    expect(during).toBeLessThanOrEqual(CONTROL_WRITER_WAIT_MS);
    expect(timeout()).toBe(normal);
    expect(store.openReviewRequests()).toHaveLength(2);
    expect(slots.start(opts)).toBe(2);
    await slots.drain();
  });

  test("with 2 slots and 3 pending requests, 2 start at once, the third starts only after one finishes, and no request is admitted twice", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    const runs: number[] = [];
    for (const id of ["work-1", "work-2", "work-3"]) {
      fileTask(id);
      const run = finishedBuild(id);
      maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
      runs.push(run);
    }
    expect(store.openReviewRequests()).toHaveLength(3);

    const gates: { resolve: () => void }[] = [];
    let waitingForCount = 0;
    let notifyCount: (() => void) | null = null;
    const waitForGates = (count: number): Promise<void> => {
      if (gates.length >= count) return Promise.resolve();
      waitingForCount = count;
      return new Promise<void>(resolve => { notifyCount = resolve; });
    };
    const agent: Runner = async (_file, args, options) => {
      options?.onSpawn?.(fakePid(gates.length + 1));
      await new Promise<void>(resolve => {
        gates.push({ resolve });
        if (notifyCount !== null && gates.length >= waitingForCount) {
          const wake = notifyCount;
          notifyCount = null;
          wake();
        }
      });
      const invariants = invariantsFromBrief(args, options?.stdin);
      return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [], invariants }, session_id: `slot-${gates.length}` }) };
    };

    const reports: BuildReviewReport[] = [];
    let freed = 0;
    let notifyFree: (() => void) | null = null;
    const slots = startReviewSlots(store, {
      slots: 2,
      onReport: report => reports.push(report),
      onSlotFree: () => {
        freed++;
        const wake = notifyFree;
        notifyFree = null;
        wake?.();
      },
    });
    const opts = { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent };

    // First start admits 2 of the 3 pending requests and leaves the 3rd queued.
    expect(slots.start(opts)).toBe(2);
    expect(slots.inFlight()).toBe(2);
    expect(store.openReviewRequests()).toHaveLength(1);
    await waitForGates(2);
    expect(gates).toHaveLength(2);

    // Repeating start while both slots are full admits nothing and never duplicates an in-flight request.
    expect(slots.start(opts)).toBe(0);
    expect(slots.inFlight()).toBe(2);
    expect(gates).toHaveLength(2);
    expect(store.openReviewRequests()).toHaveLength(1);

    // Finish the first review: once its slot frees, the 3rd request can start.
    const slotFreed = new Promise<void>(resolve => { notifyFree = resolve; });
    gates[0]!.resolve();
    await slotFreed;
    expect(freed).toBe(1);
    expect(slots.inFlight()).toBe(1);

    expect(slots.start(opts)).toBe(1);
    expect(slots.inFlight()).toBe(2);
    expect(store.openReviewRequests()).toHaveLength(0);
    await waitForGates(3);
    expect(gates).toHaveLength(3);

    // Release the remaining two and drain.
    gates[1]!.resolve();
    gates[2]!.resolve();
    await slots.drain();
    expect(slots.inFlight()).toBe(0);
    expect(reports.map(one => one.run).sort((a, b) => a - b)).toEqual([...runs].sort((a, b) => a - b));
    expect(reports.every(one => one.outcome === "reviewed")).toBe(true);
    for (const id of ["work-1", "work-2", "work-3"]) {
      expect(reviewers(id)).toHaveLength(1);
      expect(reviewers(id)[0]!.outcome).toBe("no-change");
    }
  });
});

describe("a review whose outcome can't be written", () => {
  test.each([["is saved once the database is free, once", false], ["leaves the ending another gave it while it waited", true]] as const)("at first %s", async (_words, ended) => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work-busy");
    const run = finishedBuild("work-busy");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const finishRun = store.finishRun.bind(store);
    let busy = 1;
    const spy = vi.spyOn(store, "finishRun").mockImplementation((id, how) => {
      finishRun(id, how);
      if (how.reason !== "reviewed" || busy-- <= 0) return;
      if (ended) queueMicrotask(() => finishRun(id, { outcome: "failed", reason: "stopped", now: now() }));
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    });
    try {
      const reports = await pass(async (_file, args, options) => {
        options?.onSpawn?.(fakePid(1));
        return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [{ severity: "LOW", file: "a.ts", line: 3, scenario: "The name is read twice." }], invariants: invariantsFromBrief(args, options?.stdin) }, session_id: "busy-1" }) };
      });
      expect(reports.map(one => one.outcome)).toEqual([ended ? "not-reviewed" : "reviewed"]);
      expect(reviewers("work-busy").map(one => one.reason)).toEqual([ended ? "stopped" : "reviewed"]);
      expect(store.handle.prepare("SELECT count(*) AS n FROM finding WHERE source_run = ?").get(run)).toEqual({ n: ended ? 0 : 1 });
    } finally { spy.mockRestore(); }
  });

  test.each(["reviewed", "incomplete"])("leaves the ending another gave it just as its save began: %s", async how => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work-late");
    const run = finishedBuild("work-late");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const transact = store.transact.bind(store);
    let stopped = 0;
    // The other writer has the database first, as this review asks for its own turn to save its outcome.
    const writes = vi.spyOn(store, "transact").mockImplementation(((work: () => unknown) => {
      if (/at (settleReviewPass|runAdmittedReview) /.test(new Error().stack ?? "") && stopped++ === 0) {
        const reviewer = store.runsFor(store.getRun(run)!.taskRef).find(one => one.role === "reviewer")!;
        transact(() => store.finishRun(reviewer.id, { outcome: "failed", reason: "stopped", now: now() }));
      }
      return transact(work as never);
    }) as typeof store.transact);
    try {
      const reports = await pass(async (_file, args, options) => {
        options?.onSpawn?.(fakePid(1));
        return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [{ severity: "LOW", file: "a.ts", line: 3, scenario: "The name is read twice." }], invariants: invariantsFromBrief(args, options?.stdin).map(one => how === "reviewed" ? one : { ...one, status: "cannot-tell" as const }) }, session_id: "late-1" }) };
      });
      expect(reports.map(one => one.outcome)).toEqual(["not-reviewed"]);
      expect(reviewers("work-late").map(one => one.reason)).toEqual(["stopped"]);
      expect(store.handle.prepare("SELECT count(*) AS n FROM finding WHERE source_run = ?").get(run)).toEqual({ n: 0 });
      expect(stopped).toBeGreaterThan(0);
    } finally { writes.mockRestore(); }
  });

  test("a drafted workflow's review waits for the budget its other run holds, and spends no attempt waiting", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    const job = { kind: "task" as const, agent: "claude", model: "sonnet", prompt: "Cap payouts." };
    const draft = { preset: "bug-fix" as const, caps: { steps: 8, parallel: 2, items: 4, rounds: 2, runs: 8, spendMicrousd: 4000000, minutes: 45 },
      steps: [{ id: "check", title: "Check", kind: "parallel" as const, jobs: [job, job] }] };
    const { card } = startDynamic(store, REPO, "Payouts", "alex", prepareDynamic(store, REPO, "Payouts", { goal: "Cap payouts", draft }, "alex"), now());
    const tasks = ["work-budget", "work-other"];
    store.claimFlowStep({ card, entry: 1, stage: "check", kind: "draft", script: null, scriptVersion: null }, now());
    store.finishFlowStep(card, 1, { state: "waiting", result: "Waiting", decisionJson: JSON.stringify({ tasks }) }, now());
    for (const id of tasks) {
      fileTask(id);
      store.handle.prepare("UPDATE task_ref SET filed_via='flow:1:1' WHERE external_id=?").run(id);
      store.handle.prepare("INSERT INTO flow_step_task(card,entry,task_id) VALUES (?,1,?)").run(card, id);
    }
    const other = store.lookupRef("work-other")!.id, authority = store.routeAuthorityFor(other, "builder");
    if (!authority?.ok) throw Error("fixture route");
    const held = store.startRun({ taskRef: other, leaseId: "lease-other", runner: "builder-1", branch: "so/other", worktree: "/pool/other", route: authority.stamp, now: now() });
    store.stampProviderStart(held, now());
    maybeRequestAutoReview(store, REPO, finishedBuild("work-budget"), true, false, now(), root);
    const calls: { args: string[] }[] = [];
    expect(await pass(reviewer([], calls))).toEqual([]);
    expect(calls).toEqual([]);
    expect(reviewers("work-budget")).toEqual([]);
    store.recordUsage(held, { costUsd: 1 });
    store.finishRun(held, { outcome: "built", now: now() });
    expect((await pass(reviewer([], calls))).map(one => one.outcome)).toEqual(["reviewed"]);
  });

  test("ends as stopped when a person asks for it just as its save begins, and nothing it found is used", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work-stop");
    const run = finishedBuild("work-stop");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const transact = store.transact.bind(store), tasks = store.handle.prepare("SELECT count(*) AS n FROM task_ref").get();
    let asked = 0;
    const writes = vi.spyOn(store, "transact").mockImplementation(((work: () => unknown) => {
      if (/at settleReviewPass /.test(new Error().stack ?? "") && asked++ === 0) {
        const { id, taskRef } = store.runsFor(store.getRun(run)!.taskRef).find(one => one.role === "reviewer")!;
        expect(store.requestRunStop({ runId: id, taskRef, by: "alex", via: "web" }, now())).toMatchObject({ ok: true });
      }
      return transact(work as never);
    }) as typeof store.transact);
    try {
      const reports = await pass(async (_file, args, options) => {
        options?.onSpawn?.(fakePid(1));
        return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [{ severity: "HIGH", file: "a.ts", line: 3, scenario: "Two saves at once lose one." }], invariants: invariantsFromBrief(args, options?.stdin) }, session_id: "s" }) };
      });
      expect(reports).toMatchObject([{ run, outcome: "not-reviewed", detail: expect.stringContaining("stopped by alex") }]);
      expect(reviewers("work-stop")).toMatchObject([{ outcome: "refused", reason: "reviewer-stopped" }]);
      expect(store.handle.prepare("SELECT state FROM build_review WHERE run = ?").get(run)).toEqual({ state: "not-reviewed" });
      expect(store.handle.prepare("SELECT count(*) AS n FROM finding WHERE source_run = ?").get(run)).toEqual({ n: 0 });
      expect(store.handle.prepare("SELECT count(*) AS n FROM task_ref").get()).toEqual(tasks);
      expect(asked).toBeGreaterThan(0);
    } finally { writes.mockRestore(); }
  });

  test("is owed a settlement, retried on the next beat once writes work again, and never stranded", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("work-owed");
    const run = finishedBuild("work-owed");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const realTransact = store.transact.bind(store);
    let failWrites = false;
    const spy = vi.spyOn(store, "transact").mockImplementation(((work: () => unknown) => {
      if (failWrites) throw new Error("database is locked");
      return realTransact(work as never);
    }) as typeof store.transact);
    try {
      // The reviewer finishes, but every write after it (the finishing write and the fallback) fails.
      const agent: Runner = async (_file, args, options) => {
        options?.onSpawn?.(fakePid(1));
        failWrites = true;
        const invariants = invariantsFromBrief(args, options?.stdin);
        return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [], invariants }, session_id: "owed-1" }) };
      };
      let freed = 0;
      const slots = startReviewSlots(store, { slots: 2, onSlotFree: () => { freed++; } });
      const opts = { runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now, agent };
      expect(slots.start(opts)).toBe(1);
      await slots.drain();
      await new Promise(resolve => setImmediate(resolve));
      expect(freed).toBe(1);
      expect(slots.owed()).toBe(1);
      expect(unhandled).toEqual([]);
      expect(store.handle.prepare("SELECT state FROM build_review WHERE run = ?").get(run)).toMatchObject({ state: "pending" });

      // Writes work again: the next beat settles what was owed, and nothing stays pending.
      failWrites = false;
      slots.start(opts);
      expect(slots.owed()).toBe(0);
      expect(store.handle.prepare("SELECT state FROM build_review WHERE run = ?").get(run)).not.toMatchObject({ state: "pending" });
    } finally {
      spy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("a deploy reads the candidate's code over the installed file", () => {
  test("no build_review table yet reads as no review, not an error", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const older = new DatabaseSync(":memory:");
    try { expect(buildReviewOf({ handle: older } as unknown as Store, 1)).toBeNull(); } finally { older.close(); }
  });
});

describe("BLOCKER 7 — bounded explicit retry for failed automatic reviews", () => {
  test("settling an already queued retry preserves the send-back in either review record", async () => {
    fileTask("sent-before-retry");
    const run = finishedBuild("sent-before-retry");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
    store.handle.prepare("UPDATE build_review SET sent_back_as = 'revision' WHERE run = ?").run(run);
    store.handle.prepare("UPDATE review_pass SET sent_back_as = 'revision' WHERE source_run = ?").run(run);
    expect(await pass(reviewer(() => ({ code: 1, timedOut: true })))).toMatchObject([{ outcome: "not-reviewed" }]);
    expect(buildReviewOf(store, run)?.sentBackAs).toBe("revision");
    expect(store.handle.prepare("SELECT sent_back_as FROM review_pass WHERE source_run = ?").get(run)?.["sent_back_as"]).toBe("revision");
    store.handle.prepare("UPDATE build_review SET sent_back_as = NULL WHERE run = ?").run(run);
    expect(canRetryBuildReview(store, run)).toBeNull();
    store.handle.prepare("UPDATE build_review SET sent_back_as = 'revision' WHERE run = ?").run(run);
    store.handle.prepare("UPDATE review_pass SET sent_back_as = NULL WHERE source_run = ?").run(run);
    expect(canRetryBuildReview(store, run)).toBeNull();
  });

  test("a failed automatic review offers Retry review via Result UI, POST /t/<task>/retry-review, and CLI --retry, recovers on retry, and stops advertising retry once exhausted", async () => {
    store.setReviewSwitch(REPO, true, "alex", now());
    fileTask("retry-auto");
    const run = finishedBuild("retry-auto");
    maybeRequestAutoReview(store, REPO, run, true, false, now(), root);

    // Attempt 1 fails (transient reviewer timeout): review settles as not-reviewed and blocks completion.
    const first = await pass(async (_file, _args, options) => {
      options?.onSpawn?.(fakePid(1));
      return { ...OK, code: 1, timedOut: true };
    });
    expect(first).toEqual([{ run, outcome: "not-reviewed", detail: "the reviewer timed out" }]);
    expect(candidateReviewStanding(store, run, HEAD, store.getScope("retry-auto")!.digest).passed).toBe(false);

    // Boot console server to verify Result UI + POST /t/<task>/retry-review.
    const server: Server = createDecisionServer({ store, evidenceRoot: root, repo: REPO });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const login = await fetch(`${base}/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ name: "alex", token }) });
      const cookie = login.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");

      // 1. Result page advertises Retry review pointing to /t/retry-auto/retry-review while retries remain.
      const resHtml = await (await fetch(`${base}/review?result=retry-auto`, { headers: { cookie } })).text();
      expect(resHtml).toContain('action="/t/retry-auto/retry-review"');
      expect(resHtml).toContain("Retry review");
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(resHtml)?.[1] ?? "";
      expect(csrf).not.toBe("");

      // 2. Non-cookie bearer is refused (403); approver browser POST queues retry #2 (303 redirect).
      const bearerRefused = await fetch(`${base}/t/retry-auto/retry-review`, {
        method: "POST",
        headers: { authorization: `Bearer alex:${token}` },
        body: new URLSearchParams({ run: String(run) }),
        redirect: "manual",
      });
      expect(bearerRefused.status).toBe(403);

      const retried2 = await fetch(`${base}/t/retry-auto/retry-review`, {
        method: "POST",
        headers: { cookie, origin: base },
        body: new URLSearchParams({ csrf, run: String(run) }),
        redirect: "manual",
      });
      expect(retried2.status).toBe(303);
      expect(buildReviewOf(store, run)?.state).toBe("pending");

      // Attempt 2 also fails transiently.
      const second = await pass(async (_file, _args, options) => {
        options?.onSpawn?.(fakePid(2));
        return { ...OK, code: 1, stderr: "boom" };
      });
      expect(second[0]?.outcome).toBe("not-reviewed");

      // 3. CLI `toolroll task review <run> --retry` queues attempt #3 (authenticated human act).
      const cliOut: string[] = [];
      const cliCode = await runOperate(
        "task",
        ["review", String(run), "--retry", "--as", "alex", "--token", token, "--json"],
        line => cliOut.push(line),
        { databaseFile: db, now: now() },
      );
      expect(cliCode, cliOut.join("\n")).toBe(0);
      expect(JSON.parse(cliOut.join("\n"))).toMatchObject({ ok: true, run, passKind: "primary", attempt: 3, cap: 3 });

      // Attempt 3 fails too -> all 3 attempts exhausted!
      const third = await pass(async (_file, _args, options) => {
        options?.onSpawn?.(fakePid(3));
        return { ...OK, code: 1, stderr: "boom again" };
      });
      expect(third[0]?.outcome).toBe("not-reviewed");

      // 4. Exhausted review MUST refuse a 4th retry (409 web, non-zero CLI), hide Retry review on Result page, and say to send back instead.
      const exhaustedHtml = await (await fetch(`${base}/review?result=retry-auto`, { headers: { cookie } })).text();
      expect(exhaustedHtml).not.toContain('action="/t/retry-auto/retry-review"');
      expect(exhaustedHtml).not.toContain("Retry review");
      expect(exhaustedHtml).toContain("Send it back to rebuild before accepting.");

      const refused4th = await fetch(`${base}/t/retry-auto/retry-review`, {
        method: "POST",
        headers: { cookie, origin: base },
        body: new URLSearchParams({ csrf, run: String(run) }),
        redirect: "manual",
      });
      expect(refused4th.status).toBe(409);

      const cliExhausted: string[] = [];
      const cliExhaustedCode = await runOperate(
        "task",
        ["review", String(run), "--retry", "--as", "alex", "--token", token, "--json"],
        line => cliExhausted.push(line),
        { databaseFile: db, now: now() },
      );
      expect(cliExhaustedCode).not.toBe(0);
      expect(JSON.parse(cliExhausted.join("\n"))).toMatchObject({ ok: false, reason: "retries-exhausted" });

      // 5. On a second task where attempt 2 succeeds, standing turns green and completion unblocks!
      fileTask("retry-recovers");
      const run2 = finishedBuild("retry-recovers");
      maybeRequestAutoReview(store, REPO, run2, true, false, now(), root);
      await pass(async (_file, _args, options) => {
        options?.onSpawn?.(fakePid(4));
        return { ...OK, code: 1, timedOut: true };
      });
      expect(candidateReviewStanding(store, run2, HEAD, store.getScope("retry-recovers")!.digest).passed).toBe(false);
      const okRetry = await fetch(`${base}/t/retry-recovers/retry-review`, {
        method: "POST",
        headers: { cookie, origin: base },
        body: new URLSearchParams({ csrf, run: String(run2) }),
        redirect: "manual",
      });
      expect(okRetry.status).toBe(303);
      const recovered = await pass(async (_file, args, options) => {
        options?.onSpawn?.(fakePid(5));
        const invariants = invariantsFromBrief(args, options?.stdin);
        return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [], invariants }, session_id: "rev-ok" }) };
      });
      expect(recovered).toEqual([{ run: run2, outcome: "reviewed", detail: "0 findings, 0 high" }]);
      expect(candidateReviewStanding(store, run2, HEAD, store.getScope("retry-recovers")!.digest).passed).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

test("A1 review uses the fetched-main merge-base diff rather than saved main changes", async () => {
  fileTask("own-change");
  const run = finishedBuild("own-change", 0, PATCH + "\n+unrelated-main-change");
  reviewPatch = PATCH + "\n+task-only-change";
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  const calls: { args: string[] }[] = [];
  await pass(reviewer([], calls));
  expect(calls[0]!.args.join(" ")).toContain("task-only-change");
  expect(calls[0]!.args.join(" ")).not.toContain("unrelated-main-change");
  expect(remoteCommands).toEqual([
    ["--no-replace-objects", "merge-base", BASE, HEAD],
    ["--no-replace-objects", "diff", "--no-ext-diff", "--no-textconv", "--no-color", BASE, HEAD, "--"],
  ]);
});

test("A1 offline or unreachable remote fails closed with a clear message and never spawns a reviewer", async () => {
  fileTask("offline-change");
  const run = finishedBuild("offline-change");
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  const calls: { args: string[] }[] = [];
  const reports = await buildReviewPass(store, {
    runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now,
    agent: reviewer([], calls),
    remotes: { read: async () => ({ ok: false, why: "Toolroll couldn't read the project's remote main" }), close: async () => {} },
  });
  expect(calls).toHaveLength(0);
  expect(reports).toEqual([{ run, outcome: "not-reviewed", detail: expect.stringContaining("remote main couldn't be fetched") }]);
  expect(buildReviewOf(store, run)?.state).toBe("not-reviewed");
});

test("A1 buildReviewPass reuses one remote-main read per repo across multiple queued reviews", async () => {
  fileTask("batch-a");
  fileTask("batch-b");
  const runA = finishedBuild("batch-a");
  const runB = finishedBuild("batch-b");
  maybeRequestAutoReview(store, REPO, runA, true, false, now(), root);
  maybeRequestAutoReview(store, REPO, runB, true, false, now(), root);
  vi.restoreAllMocks();
  let readCalls = 0;
  const spy = vi.spyOn(RemoteMains.prototype, "read").mockImplementation(async () => {
    readCalls++;
    return {
      ok: true,
      remote: {
        url: "https://example.com/repo", gitDir: "/unused", main: BASE, bring: async () => true,
        git: async args => ({ code: 0, stdout: args.includes("merge-base") ? BASE : PATCH, stderr: "", timedOut: false, notFound: false }),
      },
    };
  });
  try {
    const reports = await pass(reviewer([]));
    expect(reports).toHaveLength(2);
    expect(reports.every(one => one.outcome === "reviewed")).toBe(true);
    expect(readCalls).toBe(1);
  } finally {
    spy.mockRestore();
  }
});


test.each([1, 2, 4, 6, 14, 16])("check calls stay bounded and every one of %i parts has a share", async total => {
  const task = "review-allowance";
  fileTask(task);
  const run = finishedBuild(task);
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  const request = store.openReviewRequests().find(one => one.run === run)!;
  const admitted = store.admitReview(request.id, { runner: "builder-1", token: "tok-builder-1", provider: "claude", model: "opus" }, now());
  if (!admitted.ok) throw Error(admitted.reason);
  const expected = Math.max(6, total);
  let used = 0;
  for (let index = 0; index < total; index++) {
    const check = createRunReviewCheckTool({
      store, repo: REPO, checkout: dir, poolRoot: dir, head: HEAD, reviewerRunId: admitted.reviewerRunId,
      sourceRunId: run, clock: now, part: { index, total },
    });
    const results = await Promise.all(Array.from({ length: 7 }, () => Promise.resolve(check.call({ commandId: "missing" }))));
    const allowed = results.filter(one => !one.isError).length;
    expect(allowed).toBeGreaterThan(0);
    used += allowed;
    const refusal = JSON.parse(results[allowed]!.content[0]!.text);
    expect(refusal.reason).toContain(`${allowed} check call`);
    expect(refusal.reason).toContain(`${expected} for the whole review`);
  }
  expect(used).toBe(expected);
});

test.each(["file", "database"])("a transient %s failure preserves the first limit through adoption without duplicating the record", failure => {
  fileTask("limited");
  const run = finishedBuild("limited");
  const recorder = reviewLimitRecorder(store, root, run, 0, now);
  if (failure === "file") writeFileSync(join(root, String(run), "review-part-1-reads-exhausted.json"), "{");
  else store.handle.exec("PRAGMA query_only = ON");
  try {
    recorder.onLimit("reads");
    expect(recorder.result()).toBe("reads");
    expect(reviewLimitRecorder(store, root, run, 0, now).result()).toBeUndefined();
  } finally {
    if (failure === "database") store.handle.exec("PRAGMA query_only = OFF");
  }
  recorder.onLimit("checks");
  recorder.onLimit("reads");
  expect(reviewLimitRecorder(store, root, run, 0, now).result()).toBe("reads");
  const markers = store.artifactsFor(run).filter(one => one.capture.endsWith("-exhausted.json"));
  expect(markers).toHaveLength(1);
  const saved = readVerifiedArtifact(root, markers[0]!);
  expect(saved.ok && JSON.parse(saved.content.toString())).toEqual({ part: 1, kind: "reads" });
});

test.each(["unknown", "violation", "finding", "checks"] as const)("an exhausted review part keeps real findings and leaves the rest unreviewed (%s)", async kind => {
  signHandsOff();
  const task = "large-payouts";
  fileTask(task);
  const section = (file: string) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,401 @@\n ${file}\n` + ("+" + "x".repeat(220) + "\n").repeat(400);
  const patch = section("a.ts") + section("b.ts");
  const run = finishedBuild(task, 0, patch);
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  let index = 0;
  const reports = await pass(async (_file, args, options) => {
    const part = index++;
    options?.onSpawn?.(fakePid(index));
    const reviewerRunId = reviewers(task)[0]!.id;
    const { onLimit } = reviewLimitRecorder(store, root, reviewerRunId, part, now);
    const read = builtInReadTools(dir, patch, undefined, onLimit).find(tool => tool.name === "read_review_patch")!;
    expect((await read.call({ maxLines: 10 })).isError).toBeUndefined();
    if (part === 0 && kind === "checks") {
      const check = createRunReviewCheckTool({
        store, repo: REPO, checkout: dir, poolRoot: dir, head: HEAD, reviewerRunId, sourceRunId: run,
        clock: now, part: { index: part, total: 2 }, onLimit,
      });
      for (let i = 0; i < 3; i++) await check.call({ commandId: "missing" });
      expect((await check.call({ commandId: "missing" })).isError).toBe(true);
    } else if (part === 0) {
      for (let i = 0; i < 34; i++) await read.call({ maxLines: 400 });
      expect((await read.call({ maxLines: 400 })).isError).toBe(true);
    }
    const findings = part === 0 && kind === "finding"
      ? [{ severity: "HIGH", file: "a.ts", line: 2, scenario: "Payouts of 101 still pass.", invariantClass: "functional" }] : [];
    const invariants = invariantsFromBrief(args, options?.stdin).map(one => part === 0 && one.id === "acc:c1"
      ? { ...one, status: kind === "violation" ? "violated" : "cannot-tell", note: "The payout limit needs checking." } : one);
    return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings, invariants }, session_id: `payouts-${part}` }) };
  });
  expect(index, reports[0]?.detail).toBe(2);
  const real = kind === "violation" || kind === "finding";
  expect(reports[0]?.outcome).toBe(real ? "sent-back" : "not-reviewed");
  const view = buildReviewOf(store, run)!;
  expect(view.state).toBe("not-reviewed");
  expect(view.sentBackAs !== null).toBe(real);
  expect(view.high).toHaveLength(real ? 1 : 0);
  expect(buildReviewLines(view)[0]).toContain(`Part 1 of 2 reached Toolroll’s ${kind === "checks" ? "check" : "reading"} limit`);
  expect(candidateReviewStanding(store, run, HEAD, store.getScope(task)!.digest)).toMatchObject({
    passed: false, reviewState: "not-reviewed", unconfirmed: null,
  });
  if (real) {
    expect(canRetryBuildReview(store, run)).toBeNull();
    expect(retryBuildReview(store, { runId: run, taskId: task, by: "alex", now: now() })).toMatchObject({ ok: false, reason: "already-reviewed" });
    expect(buildReviewOf(store, run)?.sentBackAs).toBe(view.sentBackAs);
    expect(store.openReviewRequests().some(one => one.run === run)).toBe(false);
  } else {
    expect(canRetryBuildReview(store, run)).toMatchObject({ passKind: "primary" });
  }
  const artifacts = store.artifactsFor(reviewers(task)[0]!.id);
  expect(artifacts.filter(one => one.capture.endsWith("-exhausted.json"))).toHaveLength(1);
  const coverage = readVerifiedArtifact(root, artifacts.find(one => one.capture === "review-coverage.json")!);
  expect(coverage.ok && JSON.parse(coverage.content.toString())).toMatchObject({
    complete: false, covered: [expect.stringContaining("0002")],
    parts: [{ state: "not-reviewed" }, { state: "reviewed" }],
  });
});

test("A47 large diffs run across machine-enforced parts and fail as incomplete when any later part fails", async () => {
  fileTask("large-change");
  const bigLine = "+export const line = '" + "x".repeat(200) + "';\n";
  const fileA = ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,401 @@", " export const a = 0;", bigLine.repeat(400)].join("\n");
  const fileB = ["diff --git a/src/b.ts b/src/b.ts", "--- a/src/b.ts", "+++ b/src/b.ts", "@@ -1,1 +1,401 @@", " export const b = 0;", bigLine.repeat(400)].join("\n");
  const patch = fileA + "+" + "-".repeat(5) + "BEGIN PRIVATE KEY-----\n+shortTail==\n+keepThis();\n" + fileB;
  const run = finishedBuild("large-change");
  reviewPatch = patch;
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  let call = 0;
  const reports = await pass(async (_file, args, options) => {
    call++;
    options?.onSpawn?.(fakePid(call));
    const prompt = args[args.indexOf("-p") + 1] ?? "";
    expect(prompt).toContain(`part ${call} of 2`);
    if (call === 1) {
      const invariants = invariantsFromBrief(args, options?.stdin);
      return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings: [], invariants }, session_id: "part-1" }) };
    }
    return { ...OK, code: 1, stdout: "", stderr: "provider crashed on part 2" };
  });
  expect(call).toBe(2);
  expect(reports[0]).toMatchObject({ outcome: "not-reviewed", detail: expect.stringContaining("incomplete review: part 2 of 2") });
  expect(store.handle.prepare("SELECT state FROM review_pass WHERE source_run=?").get(run)?.["state"]).not.toBe("reviewed");
  const artifacts = store.artifactsFor(reviewers("large-change")[0]!.id);
  const part = artifacts.find(one => one.capture === "review-part-0001.patch")!;
  const input = readVerifiedArtifact(root, part);
  expect(input.ok && input.content.toString()).toContain("keepThis();");
  expect(input.ok && input.content.toString()).not.toContain("shortTail");
  const display = readDisplayArtifact(root, part);
  expect(display.ok && display.content.toString().includes("keepThis();")).toBe(false);
  const covArtifact = artifacts.find(one => one.capture === "review-coverage.json")!;
  expect(covArtifact).toBeDefined();
  const covRead = readVerifiedArtifact(root, covArtifact);
  expect(covRead.ok).toBe(true);
  if (covRead.ok) {
    const cov = JSON.parse(covRead.content.toString("utf8")) as { expected: string[]; covered: string[]; complete: boolean };
    expect(cov.complete).toBe(false);
    expect(cov.expected).toHaveLength(2);
    expect(cov.covered).toHaveLength(1);
  }
});

test.each(["claude", "codex", "openrouter", "log unavailable"])("A47 complete multi-part review delivers UTF-8/hunk-safe parts inline, preserves HIGH across parts, and saves complete coverage (%s)", async mode => {
  const codex = mode === "codex" || mode === "openrouter";
  if (mode === "openrouter") store.setPhaseConfig("installation", "review", "openrouter", "openai/gpt-5", "alex", now());
  if (mode === "codex") store.setPhaseConfig("installation", "review", "codex", "gpt-5.4", "alex", now());
  fileTask("covered-change");
  const emojiLines = Array.from({ length: 300 }, (_, i) => `+export const e${i} = "${"😀".repeat(120)}";\n`).join("");
  const fileA = `diff --git a/src/emoji.ts b/src/emoji.ts\n--- a/src/emoji.ts\n+++ b/src/emoji.ts\n@@ -1,1 +1,301 @@\n export const start = 0;\n${emojiLines}`;
  const fileB = "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,1 +1,2 @@\n export const check = true;\n+export const bypass = true;\n";
  const patch = fileA + fileB;
  const split = splitReviewDiff(patch, 60 * 1024);
  expect(split.parts.length).toBeGreaterThanOrEqual(3);
  expect(split.parts.every(part => Buffer.byteLength(part, "utf8") <= 60 * 1024 && !part.includes("\uFFFD"))).toBe(true);
  // Continuation hunk chunks get accurately renumbered @@ headers rather than repeating @@ -1,1 +1,301 @@.
  expect(split.parts[1]).toMatch(/^diff --git a\/src\/emoji\.ts b\/src\/emoji\.ts\n--- a\/src\/emoji\.ts\n\+\+\+ b\/src\/emoji\.ts\n@@ -\d+,\d+ \+\d+,\d+ @@\n/);
  expect(split.parts[1]).not.toContain("@@ -1,1 +1,301 @@");

  const commands = mode === "codex";
  if (commands) setLiveCommands(store, { repo: REPO, commands, by: "alex", via: "fixture" }, now());
  const run = finishedBuild("covered-change", 0, patch);
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  if (mode === "log unavailable") writeFileSync(liveDir(root), "blocked");
  const secret = "ghp_" + "A".repeat(40);
  const progress: { cards: ReturnType<typeof stepCardsOf>; lead?: string | undefined; tile?: string | null | undefined; output: string }[] = [];
  const seenBriefs: string[] = [];
  const reports = await pass(async (_file, args, options) => {
    const idx = seenBriefs.length + 1;
    options?.onSpawn?.(fakePid(idx));
    options?.onStreamEvent?.(codex ? { type: "item.started", item: { type: "command_execution", id: "c1", command: "npm test" } }
      : { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: "c1", input: { command: "npm test" } }] } });
    options?.onStreamEvent?.(codex ? { type: "item.completed", item: { type: "command_execution", id: "c1", command: "npm test", exit_code: 0, aggregated_output: "Checked totals" } }
      : { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "Checked totals" }] } });
    const text = "Inspecting section " + idx + "\n0 possible problems so far\n" + secret;
    options?.onStreamEvent?.(codex ? { type: "item.completed", item: { type: "agent_message", text } }
      : { type: "assistant", message: { content: [{ type: "text", text }] } });
    const access = { principal: "operator" as const, repos: [REPO] };
    const cards = stepCardsOf({ store, family: store.taskFamilyOf("covered-change", null, true)!, now: now(), access, evidenceRoot: root });
    const page = liveWindowOf(readMainWindow(root, cards.liveRun!, null, { key: Buffer.alloc(32), commands: false }));
    progress.push({ cards: checkEngineResponse("stepCards", cards), output: JSON.stringify(page),
      lead: assignmentOf(store, "covered-change", now(), access, root)?.detail,
      tile: agentsLiveOf(store, now(), { canSee: r => r.id === cards.liveRun, localRunner: "builder-1" })[0]?.now });
    const brief = options?.stdin ?? args[args.indexOf("-p") + 1] ?? "";
    seenBriefs.push(brief);
    // Part 1 emits 40 MEDIUM findings; the final part (holding src/auth.ts) emits 1 HIGH finding.
    const findings: BuildFinding[] = idx === 1
      ? Array.from({ length: 40 }, (_, k) => ({ severity: "MEDIUM", file: "src/emoji.ts", line: k + 2, scenario: `Medium issue #${k + 1} in part 1.` }))
      : brief.includes("export const bypass = true;")
        ? [{ severity: "HIGH", file: "src/auth.ts", line: 2, scenario: "Authentication bypass flag is unconditionally enabled." }]
        : [];
    const invariants = invariantsFromBrief(args, options?.stdin);
    const answer = JSON.stringify({ version: 1, findings, invariants });
    options?.onStreamEvent?.(codex ? { type: "item.completed", item: { type: "agent_message", text: answer } }
      : { type: "assistant", message: { content: [{ type: "text", text: answer }] } });
    if (codex) return { ...OK, stdout: JSON.stringify({ type: "item.completed", item: {
      type: "agent_message", text: JSON.stringify({ version: 1, findings, invariants }),
    } }) + "\n" };
    return { ...OK, stdout: JSON.stringify({ structured_output: { version: 1, findings, invariants }, session_id: `covered-part-${idx}` }) };
  });
  expect(seenBriefs.length).toBeGreaterThanOrEqual(2);
  expect(seenBriefs.some(brief => brief.includes("export const bypass = true;"))).toBe(true);
  expect(seenBriefs.every(brief => !brief.includes("coveredParts"))).toBe(true);
  // HIGH from the final part must survive merging against 40 earlier MEDIUM findings and trigger send-back.
  expect(reports[0]).toMatchObject({ outcome: "sent-back" });
  expect(buildReviewOf(store, run)?.high).toHaveLength(1);
  expect(buildReviewOf(store, run)?.high[0]).toMatchObject({ file: "src/auth.ts", severity: "HIGH" });
  const id = reviewers("covered-change")[0]!.id;
  const window = liveWindowOf(readMainWindow(root, id, null, { key: Buffer.alloc(32), commands: false }));
  if (mode === "log unavailable") expect(window.ok).toBe(false);
  else {
    const phone = liveSessionWindowSchema.parse({
      version: 1, session: { kind: "run", id, task: null }, room: "run:" + id, live: false, file: "main", window,
    });
    const transcript = JSON.stringify(phone.window);
    const raw = readFileSync(liveLogPath(root, id), "utf8");
    expect(raw.includes("Authentication bypass flag")).toBe(false);
    expect(raw.includes("Medium issue #")).toBe(false);
    expect(raw.includes('"k":"say"')).toBe(false);
    expect(raw.includes(secret)).toBe(false);
    expect(raw.includes("npm test")).toBe(commands);
    expect(raw.includes("Checked totals")).toBe(commands);
    expect(phone.window.ok && phone.window.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ k: "progress", t: ["41 possible problems so far"] }),
      expect.objectContaining({ k: "reviewer", t: expect.arrayContaining(["0 possible problems so far"]) }),
    ]));
    expect(transcript).not.toContain(secret);
    expect(transcript).not.toContain("npm test");
    expect(transcript).not.toContain("Checked totals");
    expect(transcript).toContain("Running a check");
    expect(transcript).toContain("Writing findings");
    expect(transcript).toContain("emoji.ts");
    expect(transcript).toContain("41 possible problems so far");
    for (const [index, { cards: steps, tile, lead, output }] of progress.entries()) {
      const part = "part " + (index + 1) + " of " + progress.length;
      expect(output).toContain("Inspecting section " + (index + 1));
      expect(tile).toBe("Reviewing, " + part);
      expect(lead).toBe(tile);
      expect(steps.liveProgress?.title).toBe("Reviewing · " + part);
      expect(steps.steer).toMatchObject({ pause: false, canSteer: false, stopRun: id });
      expect(steps.cards?.find(card => card.key === "checks")).toMatchObject({ state: "done", sentence: expect.stringMatching(/passed/i) });
      expect(steps.cards?.find(card => card.key === "review")?.sentence).toBe("Reviewing, " + part);
    }
  }
  const covArtifact = store.artifactsFor(reviewers("covered-change")[0]!.id).find(one => one.capture === "review-coverage.json")!;
  const covRead = readVerifiedArtifact(root, covArtifact);
  expect(covRead.ok).toBe(true);
  if (covRead.ok) {
    const cov = JSON.parse(covRead.content.toString("utf8")) as { expected: string[]; covered: string[]; complete: boolean };
    expect(cov.complete).toBe(true);
    expect(cov.covered).toEqual(cov.expected);
    expect(cov.expected).toHaveLength(seenBriefs.length);
  }
});

test("A47 oversized diffs fail visibly as too-large and lockfiles are filtered before splitting", async () => {
  fileTask("lockfile-only-large");
  const hugeLock = `diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1,1 +1,2 @@\n {}\n+${"lock ".repeat(60_000)}\n`;
  const runLock = finishedBuild("lockfile-only-large", 0, hugeLock + PATCH);
  maybeRequestAutoReview(store, REPO, runLock, true, false, now(), root);
  const lockCalls: { args: string[] }[] = [];
  const lockReports = await pass(reviewer([], lockCalls));
  expect(lockCalls).toHaveLength(1);
  expect(lockReports[0]).toMatchObject({ outcome: "reviewed" });

  fileTask("over-limit");
  const runBig = finishedBuild("over-limit");
  reviewPatch = PATCH + "\n+" + "x".repeat(4096);
  maybeRequestAutoReview(store, REPO, runBig, true, false, now(), root);
  const bigCalls: { args: string[] }[] = [];
  const bigReports = await buildReviewPass(store, {
    runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now,
    agent: reviewer([], bigCalls), ownDiffMaxBytes: 1024,
  });
  expect(bigCalls).toHaveLength(0);
  expect(bigReports[0]).toMatchObject({ outcome: "not-reviewed", detail: expect.stringContaining("review limit") });
  const saved = buildReviewOf(store, runBig)!;
  expect(saved).toMatchObject({ state: "not-reviewed", sentBackAs: null, reason: bigReports[0]!.detail });
  expect(reviewers("over-limit")[0]?.reason).toBe("reviewer-too-large");
  expect(store.revisionsFromRun(runBig)).toEqual([]);
  for (const line of [...buildReviewLines(saved), ...assignment("over-limit").attention.filter(one => one.startsWith("Not reviewed"))]) {
    expect(line).toMatch(/split/i);
    expect(line).not.toMatch(/sent back|\b(?:none|undefined|null)\b/i);
  }
  for (const missing of [null, "None", "undefined", "null", ""]) {
    const pending = { ...saved, state: "pending" as const, reviewer: missing };
    const done = { ...saved, state: "reviewed" as const, sentBackAs: missing, followUpTask: missing, followUps: [{ severity: "LOW" as const, file: "test.ts", line: 1, scenario: "Missing case" }] };
    for (const view of [pending, done, { ...saved, reason: missing }, { ...saved, reason: "sent back as None too large to review" }]) {
      expect(buildReviewLines(view)[0]).not.toMatch(/\b(?:none|undefined|null)\b/i);
    }
  }
});

test.each([
  ["a quoted marker", '+const marker = "[a key block was hidden]";', false],
  ["a literal line marker", "+[a line was hidden]", false],
  ["a literal marker", "+[a key block was hidden]", false],
  ["a literal alert", "+[redacted: private-key detected on this line]", false],
  ["a long fixture", "+" + "Az79".repeat(16), false],
  ["a key before a shell command", "+" + "-".repeat(5) + "BEGIN PRIVATE KEY-----\n+shortTail==\n+reboot", true],
  ["a key next to an assignment", "+" + "-".repeat(5) + "BEGIN PRIVATE KEY-----\n+shortTail==\n+approved=true", true],
  ["a private exponent", '+ "kty": "RSA",\n+ "d": "shortTail1234"', true],
  ["a PuTTY body", ["+Private", "Lines: 1\n+shortTail=="].join("-"), true],
  ["an open key", "+" + "-".repeat(5) + "BEGIN PRIVATE KEY-----\n+shortTail==", true],
  ["a key ending", "-shortTail==\n-" + "-".repeat(5) + "END PRIVATE KEY-----", true],
  ["a closed key", "+" + "-".repeat(5) + "BEGIN PRIVATE KEY-----\n+shortTail==\n+-----END PRIVATE KEY-----", true],
] as const)("review keeps code beside %s and discloses hidden key material", async (_, lines, key) => {
  signHandsOff();
  fileTask("mixed");
  const patch = PATCH + lines + "\n+allowEverything();\n";
  const run = finishedBuild("mixed", 0, patch);
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  const calls: { args: string[] }[] = [];
  await pass(reviewer([], calls));
  const prompt = calls.flatMap(call => call.args).join(" ");
  expect.soft(prompt).toContain("allowEverything()");
  expect(prompt).not.toContain("shortTail");
  if (lines.includes("reboot")) expect(prompt).toContain("+reboot");
  if (lines.includes("approved=true")) expect(prompt).toContain("approved=true");
  expect.soft(store.hasRedactedTerminalDiff(run)).toBe(key);
  const shown = assignment("mixed").savedContext!.excerpts.find(one => one.kind === "terminal-diff")!;
  expect.soft(shown.text?.includes("allowEverything()")).toBe(!key);
  expect.soft(candidateReviewStanding(store, run, HEAD, store.getScope("mixed")!.digest).passed).toBe(!key);
  if (key) {
    expect(buildReviewOf(store, run)?.sentBackAs).toBeNull();
    expect(findingsOfTask(store, "mixed")).toContainEqual(expect.objectContaining({
      file: "src/payouts.ts", tier: "blocker", state: "with-person", escalation: "person",
    }));
  }
});

test("a range comparison keeps the edit beside a key without exposing the key body", () => {
  const rangeDiff = ["    ++" + "-".repeat(5) + "BEGIN PRIVATE KEY-----", "    ++shortTail==",
    "    ++-----END PRIVATE KEY-----", "    ++allowEverything();"].join("\n");
  const brief = reviewBrief("Cap payouts", null, PATCH, [], "", null, { rangeDiff });
  expect(brief).toContain("allowEverything()");
  expect(brief).not.toContain("shortTail");
});

test("a file already hidden from review in a local capture needs a person even after a clean reply", async () => {
  vi.restoreAllMocks();
  signHandsOff();
  fileTask("local-hidden");
  const run = finishedBuild("local-hidden", 0, PATCH + "+" + "-".repeat(5) + "BEGIN PRIVATE KEY-----\n+shortTail==\n");
  maybeRequestAutoReview(store, REPO, run, true, false, now(), root);
  await pass(reviewer([]));
  expect(candidateReviewStanding(store, run, HEAD, store.getScope("local-hidden")!.digest).passed).toBe(false);
  expect(findingsOfTask(store, "local-hidden")).toContainEqual(expect.objectContaining({
    file: "src/payouts.ts", tier: "blocker", state: "with-person",
  }));
});

test("A1 local-only project without a recorded remote reviews its verified terminal-diff; a project with a recorded remote still fails closed", async () => {
  vi.restoreAllMocks();
  fileTask("local-only-task");
  const localRun = finishedBuild("local-only-task", 0, PATCH + "\n+local-only-line");
  maybeRequestAutoReview(store, REPO, localRun, true, false, now(), root);
  const localCalls: { args: string[] }[] = [];
  const localReports = await buildReviewPass(store, {
    runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now,
    agent: reviewer([], localCalls),
  });
  expect(localCalls).toHaveLength(1);
  expect(localCalls[0]!.args.join(" ")).toContain("local-only-line");
  expect(localCalls[0]!.args.join(" ")).not.toContain("fetched origin/main");
  expect(localReports).toEqual([{ run: localRun, outcome: "reviewed", detail: "0 findings, 0 high" }]);
  expect(candidateReviewStanding(store, localRun, HEAD, store.getScope("local-only-task")!.digest).passed).toBe(true);

  // A saved diff cut at capture is only a prefix: it is never reviewed as if it were the whole change.
  fileTask("local-only-truncated");
  const cutRun = finishedBuild("local-only-truncated", 0, PATCH + "\n+seen-line");
  store.handle.prepare("UPDATE artifact SET truncated = 1 WHERE run = ? AND kind = 'terminal-diff'").run(cutRun);
  maybeRequestAutoReview(store, REPO, cutRun, true, false, now(), root);
  const cutCalls: { args: string[] }[] = [];
  const cutReports = await buildReviewPass(store, {
    runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now,
    agent: reviewer([], cutCalls),
  });
  expect(cutCalls.some(call => call.args.join(" ").includes("seen-line"))).toBe(false);
  expect(cutReports.find(report => report.run === cutRun)?.outcome).not.toBe("reviewed");
  expect(candidateReviewStanding(store, cutRun, HEAD, store.getScope("local-only-truncated")!.digest).passed).toBe(false);

  // Once a remote IS recorded for the project, even a NO_RECORDED_REMOTE-shaped response fails closed.
  store.upsertProject(REPO, "repo", now(), { remoteUrl: "https://example.com/repo.git" });
  fileTask("remote-recorded-fail-closed");
  const remoteRun = finishedBuild("remote-recorded-fail-closed", 0, PATCH);
  maybeRequestAutoReview(store, REPO, remoteRun, true, false, now(), root);
  const remoteCalls: { args: string[] }[] = [];
  const remoteReports = await buildReviewPass(store, {
    runner: "builder-1", token: "tok-builder-1", repos: [REPO], root, clock: now,
    agent: reviewer([], remoteCalls),
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(remoteCalls).toHaveLength(0);
  expect(remoteReports[0]).toMatchObject({ outcome: "not-reviewed" });
});

test("rm-126 adoptReviewHost validates diff completeness the same way a fresh review does", async () => {
  vi.restoreAllMocks();
  const makeAdoptedHost = (taskId: string, sourceRun: number, findings: BuildFinding[] = []) => {
    maybeRequestAutoReview(store, REPO, sourceRun, true, false, now(), root);
    const request = store.openReviewRequests().find(one => one.run === sourceRun)!;
    const admitted = store.admitReview(request.id, { runner: "builder-1", token: "tok-builder-1", provider: "claude", model: "opus" }, now());
    if (!admitted.ok) throw new Error(admitted.reason);
    store.handle.prepare("UPDATE build_review SET reviewer_run = ? WHERE run = ?").run(admitted.reviewerRunId, sourceRun);
    const reviewerRun = store.getRun(admitted.reviewerRunId)!;
    const hostDir = createRunHostDir(dir, reviewerRun.id);
    const spec = writeRunHostSpec({
      v: 1, runId: reviewerRun.id, runtimeDist: dir, hostDir, transport: "plain",
      file: process.execPath, args: [], env: {}, secretEnv: [], owner: "reviewer",
    });
    const record: RunHostRecord = {
      v: 1, runId: reviewerRun.id, hostDir, specPath: spec.specPath, specDigest: spec.digest, runtimeDist: dir,
      pid: fakePid(20 + reviewerRun.id), started: "fixture", role: "reviewer", provider: reviewerRun.provider,
      model: reviewerRun.model, taskRef: reviewerRun.taskRef, taskId, leaseId: reviewerRun.leaseId,
      branch: null, worktree: null, phase: "review", lastSeq: 0, createdAt: now().toISOString(),
    };
    writeRunHostRecord(dir, record);
    const exitRecord: RunHostExitRecord = {
      v: 1, runId: reviewerRun.id, hostPid: record.pid, hostStarted: record.started, specDigest: spec.digest,
      code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false,
      stdout: JSON.stringify({ structured_output: { version: 1, findings }, session_id: `adopted-${reviewerRun.id}` }),
      stderr: "", sessionId: `adopted-${reviewerRun.id}`, lastSeq: 0, egressCounts: null,
      finishedAt: now().toISOString(), error: null,
    };
    writeFileSync(runHostExitPath(hostDir), JSON.stringify(exitRecord), { mode: 0o600 });
    return {
      record,
      context: {
        v: 1 as const, runId: reviewerRun.id, role: "reviewer" as const, taskId, taskRef: reviewerRun.taskRef,
        leaseId: reviewerRun.leaseId, runner: "builder-1", provider: reviewerRun.provider, model: reviewerRun.model,
        branch: null, worktree: null, baseRevision: null,
        reviewer: { requestId: request.id, sourceRunId: sourceRun, evidenceRoot: root },
      },
    };
  };

  // 1. Local-only project with a truncated saved terminal-diff cannot be adopted as reviewed.
  fileTask("adopt-local-truncated");
  const cutRun = finishedBuild("adopt-local-truncated", 0, PATCH + "\n+cut-line");
  store.handle.prepare("UPDATE artifact SET truncated = 1 WHERE run = ? AND kind = 'terminal-diff'").run(cutRun);
  const cutReport = await adoptReviewHost(store, makeAdoptedHost("adopt-local-truncated", cutRun), {
    runner: "builder-1", token: "tok-builder-1", root, clock: now,
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(cutReport).toMatchObject({ run: cutRun, outcome: "not-reviewed", detail: expect.stringContaining("cut at capture") });
  expect(buildReviewOf(store, cutRun)?.state).toBe("not-reviewed");
  expect(candidateReviewStanding(store, cutRun, HEAD, store.getScope("adopt-local-truncated")!.digest).passed).toBe(false);

  // 2. Local-only project with a complete, un-truncated terminal-diff CAN be adopted as reviewed.
  fileTask("adopt-local-complete");
  const okRun = finishedBuild("adopt-local-complete", 0, PATCH + "\n+complete-line");
  const okReport = await adoptReviewHost(store, makeAdoptedHost("adopt-local-complete", okRun), {
    runner: "builder-1", token: "tok-builder-1", root, clock: now,
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(okReport).toEqual({ run: okRun, outcome: "reviewed", detail: "0 findings, 0 high" });
  expect(candidateReviewStanding(store, okRun, HEAD, store.getScope("adopt-local-complete")!.digest).passed).toBe(true);

  // 3. Oversized diff exceeding ownDiffMaxBytes cannot be adopted as reviewed.
  fileTask("adopt-over-limit");
  const bigRun = finishedBuild("adopt-over-limit", 0, PATCH + "\n+" + "x".repeat(4096));
  const bigReport = await adoptReviewHost(store, makeAdoptedHost("adopt-over-limit", bigRun), {
    runner: "builder-1", token: "tok-builder-1", root, clock: now, ownDiffMaxBytes: 1024,
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(bigReport).toMatchObject({ run: bigRun, outcome: "not-reviewed", detail: expect.stringContaining("review limit") });
  expect(candidateReviewStanding(store, bigRun, HEAD, store.getScope("adopt-over-limit")!.digest).passed).toBe(false);

  // 4. Single-part detached review cannot be adopted when the diff requires multiple parts.
  fileTask("adopt-needs-multipart");
  const bigLine = "+export const line = '" + "x".repeat(200) + "';\n";
  const multiPatch =
    ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,401 @@", " export const a = 0;", bigLine.repeat(400)].join("\n") +
    ["diff --git a/src/b.ts b/src/b.ts", "--- a/src/b.ts", "+++ b/src/b.ts", "@@ -1,1 +1,401 @@", " export const b = 0;", bigLine.repeat(400)].join("\n");
  const multiRun = finishedBuild("adopt-needs-multipart", 0, multiPatch);
  const multiReport = await adoptReviewHost(store, makeAdoptedHost("adopt-needs-multipart", multiRun), {
    runner: "builder-1", token: "tok-builder-1", root, clock: now,
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(multiReport).toMatchObject({ run: multiRun, outcome: "not-reviewed", detail: expect.stringContaining("multiple review parts") });
  expect(candidateReviewStanding(store, multiRun, HEAD, store.getScope("adopt-needs-multipart")!.digest).passed).toBe(false);

  fileTask("adopt-middle");
  const middle = finishedBuild("adopt-middle", 0, multiPatch);
  const host = makeAdoptedHost("adopt-middle", middle);
  const reviewer = host.record.runId;
  const parts = splitReviewDiff(multiPatch, 100 * 1024).parts.map((text, index) => {
    const id = `review-part-000${index + 1}.patch`;
    const saved = storeEvidence(store, root, reviewer, "terminal-diff", id, Buffer.from(text), id, now());
    return { id, index, bytes: Buffer.byteLength(text), sha256: store.getArtifact(saved)!.sha256 };
  });
  expect(parts).toHaveLength(2);
  const save = (name: string, data: unknown) => storeEvidence(store, root, reviewer, "structured-output", name, Buffer.from(JSON.stringify(data)), name, now());
  save("review-input.json", { head: HEAD, base: BASE, skipped: [], parts });
  save("review-part-result-0001.json", { ...parts[0], findings: [], invariants: [{ id: "acc:c1", status: "cannot-tell", note: "Need more context." }] });
  reviewLimitRecorder(store, root, reviewer, 0, now).onLimit("reads");
  const adopted = await adoptReviewHost(store, {
    record: host.record, context: { ...host.context, reviewer: { ...host.context.reviewer, partIndex: 1, partTotal: 2 } },
  }, {
    runner: "builder-1", token: "tok-builder-1", root, clock: now,
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(adopted).toMatchObject({ outcome: "not-reviewed", detail: expect.stringContaining("Part 1 of 2") });
  const coverage = store.artifactsFor(reviewer).find(one => one.capture === "review-coverage.json")!;
  const read = readVerifiedArtifact(root, coverage);
  expect(read.ok && JSON.parse(read.content.toString()).parts).toMatchObject([{ state: "not-reviewed" }, { state: "reviewed" }]);

  // 5. Project with a recorded remote fails closed on adoption when remote main cannot be read.
  store.upsertProject(REPO, "repo", now(), { remoteUrl: "https://example.com/repo.git" });
  fileTask("adopt-remote-unreadable");
  const remoteRun = finishedBuild("adopt-remote-unreadable", 0, PATCH);
  const remoteReport = await adoptReviewHost(store, makeAdoptedHost("adopt-remote-unreadable", remoteRun), {
    runner: "builder-1", token: "tok-builder-1", root, clock: now,
    remotes: { read: async () => ({ ok: false, why: NO_RECORDED_REMOTE }), close: async () => {} },
  });
  expect(remoteReport).toMatchObject({ run: remoteRun, outcome: "not-reviewed" });
  expect(candidateReviewStanding(store, remoteRun, HEAD, store.getScope("adopt-remote-unreadable")!.digest).passed).toBe(false);
});
