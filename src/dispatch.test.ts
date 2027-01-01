import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { pinGemini } from "../test/gemini-pin.js";
import { acquireIfReady, finalize } from "./claim.js";
import {
  builderReadyFor,
  diagnoseTaskDispatch,
  diagnosisIsDispatchable,
  taskReadinessBlocker,
  withDispatchDiagnoses,
  retryWhenWords,
  watchStalledProjects,
} from "./dispatch.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { approveReleaseWithPasskey } from "../test/release-fixture.js";
import { openStore, type Store } from "./store.js";
import { resolve } from "node:path";
import { workIndexTask } from "./work-index.js";
import { outOfQuota, quotaStallWords, setFallbackChain, setPaidGrant } from "./fallback.js";
import { setAuthMode } from "./keys.js";

const T0 = new Date("2026-09-08T16:00:00.000Z");
const REPO = resolve("never-stuck-test-repo");
const TOKEN = "runner-token";
let approverToken = "";

function file(store: Store, id: string, gemini = false): number {
  store.createTask({ id, title: id }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, REPO);
  if (gemini) pinGemini(store, id, "gemini-4-neon");
  store.saveScope({
    taskId: id,
    goal: `finish ${id}`,
    outOfScope: null,
    touches: [],
    budgetMicrousd: null,
    acceptance: [],
    proposedAt: T0.toISOString(),
    digest: `digest-${id}`,
    approvedAt: null,
    approvedBy: null,
    approvedDigest: null,
  });
  const signed = approve(store, id, "operator", T0, store.getScope(id)?.digest ?? "", approverToken);
  if (!signed.ok) throw new Error(`approval refused: ${signed.reason}`);
  return ref;
}

function enroll(store: Store): void {
  register(store, {
    name: "worker",
    host: "test",
    capacity: 1,
    repos: [REPO],
    now: T0,
    newToken: () => TOKEN,
  });
}

describe("Never Stuck dispatch diagnosis", () => {
  let store: Store;

  beforeEach(() => {
    store = openStore(":memory:");
    store.setPhaseConfig("installation", "build", "claude", "sonnet", "test", T0);
    store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0); // v47: every phase names an exact model
    store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
    const added = addApprover(store, "operator", T0);
    if (!added.ok) throw new Error("approver bootstrap refused");
    approverToken = added.token;
  });

  afterEach(() => store.close());

  test("covers waiting, retrying, running, and terminal with one contract", () => {
    const ref = file(store, "t-life");

    expect(diagnoseTaskDispatch(store, "t-life", T0)).toMatchObject({
      condition: "waiting",
      code: "no-worker-registered",
      action: "start-worker",
      summary: "Builder not connected",
      detail: "This project has not been connected to a builder yet.",
    });

    enroll(store);
    const ready = diagnoseTaskDispatch(store, "t-life", T0);
    expect(ready).toMatchObject({ condition: "retrying", code: "ready", role: "builder" });
    expect(diagnosisIsDispatchable(ready)).toBe(true);

    expect(acquireIfReady(store, ref, "worker", {
      token: TOKEN,
      repo: REPO,
      now: T0,
      newLeaseId: () => "lease-life",
    })).toMatchObject({ ok: true });
    // Taken, with no attempt open: nothing runs yet, so it still waits.
    expect(diagnoseTaskDispatch(store, "t-life", T0)).toMatchObject({ code: "ready", condition: "retrying" });
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("fixture route missing");
    store.startRun({ taskRef: ref, leaseId: "lease-life", runner: "worker", branch: "toolroll/t-life", worktree: REPO,
      provider: authority.stamp.provider, ...(authority.stamp.model === null ? {} : { model: authority.stamp.model }), route: authority.stamp, now: T0 });
    expect(diagnoseTaskDispatch(store, "t-life", T0)).toMatchObject({ condition: "running", code: "running" });

    store.setTaskState("t-life", "done", new Date(T0.getTime() + 1_000));
    expect(diagnoseTaskDispatch(store, "t-life", new Date(T0.getTime() + 1_000))).toMatchObject({ condition: "waiting", code: "needs-verification" });
    store.setTaskState("t-life", "cancelled", new Date(T0.getTime() + 2_000));
    expect(diagnoseTaskDispatch(store, "t-life", new Date(T0.getTime() + 2_000))).toMatchObject({ condition: "terminal", code: "cancelled" });
  });

  test("a refuted build stays actionable after a newer successful review; acceptance is explicit", () => {
    const ref = file(store, "t-proof");
    enroll(store);
    expect(acquireIfReady(store, ref, "worker", { token: TOKEN, repo: REPO, now: T0, newLeaseId: () => "lease-proof" }).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("fixture route missing");
    const run = store.startRun({ taskRef: ref, leaseId: "lease-proof", runner: "worker", branch: "feat/proof", worktree: REPO,
      provider: authority.stamp.provider, ...(authority.stamp.model === null ? {} : { model: authority.stamp.model }),
      route: authority.stamp, now: T0 });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.saveProofVerdict(run, "refuted", ["signed statement changed"], T0);
    store.setTaskState("t-proof", "done", T0);
    // A historical review row must never replace the build's result.
    store.raw().prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, parent_run, outcome, started_at, finished_at) VALUES (?, 'lease-proof', 'worker', 'reviewer', 'claude', ?, 'no-change', ?, ?)").run(ref, run, T0.toISOString(), T0.toISOString());
    // A refuted verdict whose reason is NOT a failed check (here: a changed
    // signed statement) reads as mismatched evidence — never as "checks
    // failed" (workspace package 1's truthful-status contract).
    expect(diagnoseTaskDispatch(store, "t-proof", T0)).toMatchObject({ condition: "waiting", code: "proof-refuted", summary: "Result saved, but its record does not match", action: "open-result" });
    expect(diagnosisIsDispatchable(diagnoseTaskDispatch(store, "t-proof", T0))).toBe(false);
    // The same verdict with the verify command's own failure reason names
    // the failed check and its exit code.
    store.saveProofVerdict(run, "refuted", ["the repository's approved verification command exited 1"], T0);
    expect(diagnoseTaskDispatch(store, "t-proof", T0)).toMatchObject({ code: "proof-refuted", summary: "Changes saved, but checks failed" });
    expect(diagnoseTaskDispatch(store, "t-proof", T0)?.detail).toContain("(exit 1)");
    store.acceptProof(run, "operator", "Reviewed the exact exception", T0);
    // Acceptance stays an exception: it never becomes "checks passed".
    const accepted = diagnoseTaskDispatch(store, "t-proof", T0);
    expect(accepted).toMatchObject({ condition: "terminal", code: "complete", summary: "Accepted with an exception" });
    // …and it never claims the checks failed or passed on its own: the
    // machine's recorded verdict is restated as it stands.
    expect(accepted?.detail).toContain("The checks are unchanged: the approved check failed against it (exit 1).");
    expect(accepted?.detail).not.toMatch(/not passed by the machine|checks passed/i);
  });

  test("historical review states remain inspectable without queuing another review stage", () => {
    const ref = file(store, "t-review-state");
    enroll(store);
    expect(acquireIfReady(store, ref, "worker", { token: TOKEN, repo: REPO, now: T0, newLeaseId: () => "lease-review-state" }).ok).toBe(true);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("fixture route missing");
    const run = store.startRun({ taskRef: ref, leaseId: "lease-review-state", runner: "worker", branch: "feat/review-state", worktree: REPO,
      provider: authority.stamp.provider, ...(authority.stamp.model === null ? {} : { model: authority.stamp.model }), route: authority.stamp, now: T0 });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.saveProofVerdict(run, "verified", [], T0);
    store.setTaskState("t-review-state", "done", T0);
    const request = (): number => Number(store.raw().prepare("INSERT INTO review_request (run, requested_by, basis, requested_at) VALUES (?, 'operator', 'human', ?)").run(run, T0.toISOString()).lastInsertRowid);
    const root = (attempt: number, requestId: number): number => {
      const inserted = store.raw().prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, parent_run, started_at, review_attempt) VALUES (?, 'review-state', 'worker', 'reviewer', 'claude', ?, ?, ?)").run(ref, run, T0.toISOString(), attempt);
      store.raw().prepare("UPDATE review_request SET consumed_at = ?, consumed_reason = 'dispatched', reviewer_run = ? WHERE id = ?").run(T0.toISOString(), Number(inserted.lastInsertRowid), requestId);
      return Number(inserted.lastInsertRowid);
    };
    expect(diagnoseTaskDispatch(store, "t-review-state", T0)).toMatchObject({ condition: "terminal", code: "complete", review: null });
    const first = request();
    expect(diagnoseTaskDispatch(store, "t-review-state", T0)).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result", review: { state: "queued", attempt: 1, cap: 3, retriesRemaining: 2, queued: { requestedBy: "operator", origin: "operator" } } });
    const review = root(1, first);
    expect(diagnoseTaskDispatch(store, "t-review-state", T0)).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", review: { state: "running", attempt: 1, retriesRemaining: 0 } });
    expect(diagnoseTaskDispatch(store, "t-review-state", new Date(T0.getTime() + 60 * 60_000))).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result", review: { state: "running", attempt: 1 } });
    store.finishRun(review, { outcome: "failed", reason: "reviewer-ingestion: database busy", now: T0 });
    // Retain historical failure facts while opening the saved result.
    const failed = diagnoseTaskDispatch(store, "t-review-state", T0);
    expect(failed).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result",
      review: { state: "retryable", attempt: 1, cap: 3, retriesUsed: 0, retriesRemaining: 2, latestRun: review, latestReason: "reviewer-ingestion: database busy", interrupted: false } });
    expect(failed?.action).not.toBe("retry-review");
    expect(diagnosisIsDispatchable(failed)).toBe(false);
    // A historical queued retry is visible as data, never the next work stage.
    const second = request();
    const queuedRetry = diagnoseTaskDispatch(store, "t-review-state", T0);
    expect(queuedRetry).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result", review: { state: "queued", attempt: 2, retriesRemaining: 1, latestRun: review, queued: { requestedBy: "operator", origin: "operator" } } });
    expect(diagnosisIsDispatchable(queuedRetry)).toBe(false);
    // A retry is always an operator's ask (explicit-only): the typed view
    // names the asker and the origin, never 'automatic' past attempt 1.
    expect(store.raw().prepare("SELECT origin FROM review_request WHERE id = ?").get(second)).toEqual({ origin: "operator" });
    const retry = root(2, second);
    expect(diagnoseTaskDispatch(store, "t-review-state", T0)).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", review: { state: "running", attempt: 2 } });
    store.finishRun(retry, { outcome: "failed", reason: "interrupted", now: T0 });
    const interrupted = diagnoseTaskDispatch(store, "t-review-state", T0);
    expect(interrupted).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result", review: { state: "retryable", attempt: 2, retriesUsed: 1, retriesRemaining: 1, latestRun: retry, interrupted: true } });
    expect(diagnosisIsDispatchable(interrupted)).toBe(false);
    const third = request();
    const last = root(3, third);
    store.finishRun(last, { outcome: "failed", reason: "reviewer-agent", now: T0 });
    // Even exhausted historical reviews keep the result available without a retry action.
    const exhausted = diagnoseTaskDispatch(store, "t-review-state", T0);
    expect(exhausted).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result", review: { state: "exhausted", attempt: 3, retriesUsed: 2, retriesRemaining: 0, latestRun: last, latestReason: "reviewer-agent" } });
    expect(exhausted?.action).not.toBe("retry-review");
    expect(diagnosisIsDispatchable(exhausted)).toBe(false);
    store.acceptProof(run, "operator", "Accepted the verified build after inspecting its result", T0);
    expect(diagnoseTaskDispatch(store, "t-review-state", T0)).toMatchObject({ condition: "terminal", code: "complete", review: { state: "exhausted" } });

    // A successful retry reads as complete and says which attempt landed it.
    const other = file(store, "t-review-won");
    const otherAuthority = store.routeAuthorityFor(other, "builder");
    if (!otherAuthority?.ok) throw new Error("fixture route missing");
    const won = store.startRun({ taskRef: other, leaseId: "lease-review-won", runner: "worker", branch: "feat/review-won", worktree: REPO,
      provider: otherAuthority.stamp.provider, ...(otherAuthority.stamp.model === null ? {} : { model: otherAuthority.stamp.model }), route: otherAuthority.stamp, now: T0 });
    store.finishRun(won, { outcome: "built", committed: true, now: T0 });
    store.saveProofVerdict(won, "verified", [], T0);
    store.setTaskState("t-review-won", "done", T0);
    store.raw().prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, parent_run, started_at, finished_at, outcome, reason, review_attempt) VALUES (?, 'x', 'worker', 'reviewer', 'claude', ?, ?, ?, 'failed', 'reviewer-timeout', 1)").run(other, won, T0.toISOString(), T0.toISOString());
    store.raw().prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, parent_run, started_at, finished_at, outcome, reason, review_attempt) VALUES (?, 'y', 'worker', 'reviewer', 'claude', ?, ?, ?, 'no-change', 'reviewed — 0 comment(s)', 2)").run(other, won, T0.toISOString(), T0.toISOString());
    const complete = diagnoseTaskDispatch(store, "t-review-won", T0);
    expect(complete).toMatchObject({ condition: "terminal", code: "complete", summary: "Ready", action: "open-result", review: { state: "succeeded", attempt: 2, retriesUsed: 1, retriesRemaining: 0 } });
    expect(complete?.detail).toContain("succeeded on attempt 2 of 3");
  });

  test("a builder that checks in while its loop for the project stopped is never 'ready' (self-healing)", () => {
    file(store, "t-stalled");
    enroll(store);
    const at = (ms: number) => new Date(T0.getTime() + ms);
    // A cron builder never watched the project: free as before.
    expect(diagnoseTaskDispatch(store, "t-stalled", T0)).toMatchObject({ code: "ready" });
    store.acquireWatchLease("worker", REPO, "inc-a", 60_000, T0);
    expect(diagnoseTaskDispatch(store, "t-stalled", at(10_000))).toMatchObject({ code: "ready" });
    expect(builderReadyFor(store, REPO, at(10_000))).toBe(true);
    // Its lease lapsed while the builder still checks in (its other projects' loops keep it fresh): not free here.
    store.touchRunner("worker", at(61_000));
    expect(diagnoseTaskDispatch(store, "t-stalled", at(61_000))).toMatchObject({
      code: "watch-stalled", condition: "waiting", summary: "Builder restarting", detail: "This project's builder stopped; Toolroll is restarting it.",
    });
    expect(diagnosisIsDispatchable(diagnoseTaskDispatch(store, "t-stalled", at(61_000)))).toBe(false);
    expect(builderReadyFor(store, REPO, at(61_000))).toBe(false);
    // The Tasks list reads the same: a wait on Toolroll, never a person's need.
    const row = workIndexTask(store, "t-stalled", at(61_000), { principal: "operator", repos: null, includeUnplaced: true });
    expect(row?.status.detail).toBe("Waiting: this project's builder stopped, and Toolroll is restarting it.");
    expect(row?.ask).toBeNull();
    expect(row?.status.views).not.toContain("needs-you");
    // The loop is back (a takeover or a late renewal): ready again.
    store.acquireWatchLease("worker", REPO, "inc-b", 60_000, at(62_000));
    expect(diagnoseTaskDispatch(store, "t-stalled", at(63_000))).toMatchObject({ code: "ready" });
    expect(workIndexTask(store, "t-stalled", at(63_000), { principal: "operator", repos: null, includeUnplaced: true })?.status.detail).not.toMatch(/restarting/);
  });

  test("a task whose agent isn't installed says so, with the install command, everywhere it is read", () => {
    // Gemini chosen as the builder; the builder's own check sees `gemini` missing from its PATH.
    store.setPhaseConfig("installation", "build", "gemini", "gemini-4-neon", "test", T0);
    file(store, "t-gemini", true);
    enroll(store);
    expect(diagnoseTaskDispatch(store, "t-gemini", T0)).toMatchObject({ code: "ready" });
    const seen = (state: "ready" | "unavailable", probe: string) => store.recordProviderReadiness("worker", [{ provider: "gemini", state, reason: "`gemini` is not installed on this runner's PATH", probe }], T0);
    seen("unavailable", "path");
    const sentence = "Gemini isn't installed on this computer: run `npm install -g @google/gemini-cli`, and the task starts by itself.";
    expect(diagnoseTaskDispatch(store, "t-gemini", T0)).toMatchObject({ code: "agent-not-installed", condition: "waiting", summary: "Gemini isn't installed", detail: sentence });
    expect(diagnosisIsDispatchable(diagnoseTaskDispatch(store, "t-gemini", T0))).toBe(false);
    // The Tasks list and the workbench read the same sentence, as a person's need.
    const row = workIndexTask(store, "t-gemini", T0, { principal: "operator", repos: null, includeUnplaced: true });
    expect(row?.status.detail).toBe(sentence);
    expect(row?.status.views).toContain("needs-you");
    // Another failure (a version check) is no proof it's missing: it keeps its old answer.
    seen("unavailable", "version");
    expect(diagnoseTaskDispatch(store, "t-gemini", T0)).toMatchObject({ code: "ready" });
    expect(workIndexTask(store, "t-gemini", T0, { principal: "operator", repos: null, includeUnplaced: true })?.status.detail).not.toContain("isn't installed");
    // Installed: it starts.
    seen("ready", "version");
    expect(diagnoseTaskDispatch(store, "t-gemini", T0)).toMatchObject({ code: "ready" });
  });

  test("a plan waiting for a planner that isn't installed names it and its install", () => {
    store.setPhaseConfig("installation", "plan", "codex", "gpt-6-astra", "test", T0);
    enroll(store);
    store.createTask({ id: "t-plan", title: "plan" }, T0);
    const ref = store.refFor("built-in", "t-plan").id;
    store.placeTask(ref, REPO);
    store.requestPlan(ref, T0);
    store.recordProviderReadiness("worker", [{ provider: "codex", state: "unavailable", reason: "`codex` is not installed on this runner's PATH", probe: "path" }], T0);
    const sentence = "Codex isn't installed on this computer: run `npm install -g @openai/codex`, and the task starts by itself.";
    expect(diagnoseTaskDispatch(store, "t-plan", T0)).toMatchObject({ code: "agent-not-installed", summary: "Codex isn't installed", detail: sentence, role: "planner" });
    expect(workIndexTask(store, "t-plan", T0, { principal: "operator", repos: null, includeUnplaced: true })?.status.detail).toBe(sentence);
  });

  test("a build waits for the project's own limit in plain words, and planning never counts against it", () => {
    register(store, { name: "worker", host: "test", capacity: 3, repos: [REPO], now: T0, newToken: () => TOKEN });
    const runOf = (id: string, role: "builder" | "planner") => {
      const ref = file(store, id), lease = `lease-${id}`;
      const taken = acquireIfReady(store, ref, "worker", { token: TOKEN, repo: REPO, now: T0, newLeaseId: () => lease });
      if (!taken.ok) throw new Error(`claim refused: ${taken.reason}`);
      return Number(store.raw().prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at) VALUES (?, ?, 'worker', ?, 'claude', 'b', '/tmp/w', ?)").run(ref, lease, role, T0.toISOString()).lastInsertRowid);
    };
    runOf("t-one", "builder");
    const planning = runOf("t-two", "planner");
    file(store, "t-next");
    // One build and one plan: the project (two at once by default) still has room for a build.
    expect(diagnoseTaskDispatch(store, "t-next", T0)).toMatchObject({ code: "ready" });
    store.raw().prepare("UPDATE run SET role = 'builder' WHERE id = ?").run(planning);
    expect(diagnoseTaskDispatch(store, "t-next", T0)).toMatchObject({
      code: "worker-at-capacity", detail: "This project builds 2 tasks at once. It starts when one finishes." });
    // The list says only what is true of every queued task; the task's own line above says why.
    expect(workIndexTask(store, "t-next", T0, { principal: "operator", repos: null, includeUnplaced: true })?.status.detail)
      .toBe("Waiting its turn to start.");
  });

  describe("a running release check holds other builds on this Mac (plane-enforced quiet)", () => {
    const at = (ms: number) => new Date(T0.getTime() + ms);
    const TWO = "two-builder-token";
    /** A release task whose builder has its check under way: a live claim, an unfinished run and a sealed attempt. */
    function checking(id: string, options: { release?: "purpose" | "authority"; ttlMs?: number } = {}): { ref: number; run: number; lease: string } {
      let ref: number;
      if (options.release === "authority") ref = file(store, id);
      else {
        // The purpose must be part of the approved digest before the worker claims it.
        store.createTask({ id, title: id }, T0);
        ref = store.refFor("built-in", id).id;
        store.placeTask(ref, REPO);
        const grant = store.setVerifyCommand({ repo: REPO, command: "node --test", timeoutMs: 60_000, approvedBy: "operator" }, T0);
        const candidate = "a".repeat(40);
        const scope = propose(store, { taskId: id, goal: "Verify release", candidate, now: T0,
          acceptance: [{ id: "c1", statement: "The release check passes", how: null, evidence: ["check"] }],
          releaseCheck: { version: 1, purpose: "release-check", repo: REPO, packageVersion: "1.0.0", branch: "release-1.0.0", pr: 1,
            base: "main", approvedSha: candidate, approvedTree: "b".repeat(40), grant: { id: grant.id, digest: grant.digest }, access: store.projectCheckAccess(REPO) } });
        expect(approveReleaseWithPasskey(store, id, "operator", T0, scope.digest)).toMatchObject({ ok: true });
      }
      const lease = `lease-${id}`;
      const taken = acquireIfReady(store, ref, "checker", { token: TWO, repo: REPO, now: T0, newLeaseId: () => lease, ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }) });
      if (!taken.ok) throw new Error(`check claim refused: ${taken.reason}`);
      const run = Number(store.raw().prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, branch, worktree, started_at) VALUES (?, ?, 'checker', 'builder', 'claude', 'release', '/tmp/w', ?)").run(ref, lease, T0.toISOString()).lastInsertRowid);
      let authority: number | null = null;
      if (options.release === "authority") { store.raw().exec("PRAGMA foreign_keys = OFF"); authority = 4242; }
      store.raw().prepare("INSERT INTO release_check_attempt (run, authority, mode, inventory_digest, context_digest, nonce_hash, created_at) VALUES (?, ?, 'full', 'i', 'c', 'n', ?)").run(run, authority, T0.toISOString());
      return { ref, run, lease };
    }
    beforeEach(() => {
      register(store, { name: "worker", host: "test", capacity: 1, repos: [REPO], now: T0, newToken: () => TOKEN });
      register(store, { name: "checker", host: "test", capacity: 1, repos: [REPO], now: T0, newToken: () => TWO });
    });

    test("another build waits, in words, and can't be claimed; the check's own task is never held", () => {
      const check = checking("t-release");
      const other = file(store, "t-other");
      expect(diagnoseTaskDispatch(store, "t-other", at(1_000))).toMatchObject({
        code: "release-check-quiet", condition: "waiting", action: null, detail: "Waiting: a release check is running on this Mac. This task starts by itself when the check ends.",
      });
      expect(diagnosisIsDispatchable(diagnoseTaskDispatch(store, "t-other", at(1_000)))).toBe(false);
      expect(acquireIfReady(store, other, "worker", { token: TOKEN, repo: REPO, now: at(1_000) })).toMatchObject({ ok: false, reason: "release-check" });
      // The Tasks list reads the same wait, never a person's need.
      const row = workIndexTask(store, "t-other", at(1_000), { principal: "operator", repos: null, includeUnplaced: true });
      expect(row?.status.detail).toBe("Waiting: a release check is running on this Mac.");
      expect(row?.ask).toBeNull();
      // The check's own task: it is running, never "waiting for a release check".
      expect(diagnoseTaskDispatch(store, "t-release", at(1_000))?.code).toBe("running");
      // It ends: the other task is ready again by itself, and its claim goes through.
      store.raw().prepare("UPDATE run SET outcome = 'built', finished_at = ? WHERE id = ?").run(at(2_000).toISOString(), check.run);
      expect(diagnoseTaskDispatch(store, "t-other", at(3_000))).toMatchObject({ code: "ready" });
      expect(acquireIfReady(store, other, "worker", { token: TOKEN, repo: REPO, now: at(3_000) })).toMatchObject({ ok: true });
    });

    test("a check sealed under a release authority holds too; planning never waits", () => {
      checking("t-auth", { release: "authority" });
      file(store, "t-held");
      expect(diagnoseTaskDispatch(store, "t-held", at(1_000))?.code).toBe("release-check-quiet");
      // A planner only talks to a model: it is never held.
      store.createTask({ id: "t-plan", title: "t-plan" }, T0);
      const planRef = store.refFor("built-in", "t-plan").id;
      store.placeTask(planRef, REPO);
      store.requestPlan(planRef, T0);
      expect(diagnoseTaskDispatch(store, "t-plan", at(1_000))?.code).not.toBe("release-check-quiet");
    });

    // Adversarial: the hold never outlives the check, and nothing but a release check makes one.
    test("no hold from a check whose lease lapsed, a released claim, a settled attempt, or a check that isn't a release's", () => {
      const lapsed = checking("t-lapsed", { ttlMs: 60_000 });
      /** The builders keep checking in throughout. */
      const live = (ms: number) => { store.touchRunner("worker", at(ms)); store.touchRunner("checker", at(ms)); return at(ms); };
      file(store, "t-free");
      expect(diagnoseTaskDispatch(store, "t-free", live(30_000))?.code).toBe("release-check-quiet");
      // Its builder died: the lease ran out, nothing released it, the run never finished. The hold lifts by itself.
      expect(diagnoseTaskDispatch(store, "t-free", live(61_000))?.code).toBe("ready");
      store.raw().prepare("UPDATE claim SET expires_at = ? WHERE lease_id = ?").run(at(3_600_000).toISOString(), lapsed.lease);
      store.raw().prepare("UPDATE claim SET released_at = ?, released_by = 'released' WHERE lease_id = ?").run(at(40_000).toISOString(), lapsed.lease);
      expect(diagnoseTaskDispatch(store, "t-free", live(41_000))?.code).toBe("ready");
      store.raw().prepare("UPDATE claim SET released_at = NULL, released_by = NULL WHERE lease_id = ?").run(lapsed.lease);
      store.raw().prepare("UPDATE release_check_attempt SET settled_at = ? WHERE run = ?").run(at(42_000).toISOString(), lapsed.run);
      expect(diagnoseTaskDispatch(store, "t-free", live(43_000))?.code).toBe("ready");
      // The nightly check of main (a sealed attempt, no release terms, purpose or authority) holds nothing.
      store.raw().prepare("UPDATE release_check_attempt SET settled_at = NULL WHERE run = ?").run(lapsed.run);
      store.raw().prepare("UPDATE task_scope SET release_check_json = NULL WHERE task_id = 't-lapsed'").run();
      expect(diagnoseTaskDispatch(store, "t-free", live(44_000))?.code).toBe("ready");
    });
  });

  test("the queue against the builders' live watch leases: a stalled project is listed with its ready tasks, nothing else (doctor)", () => {
    file(store, "t-a");
    file(store, "t-b");
    enroll(store);
    const at = (ms: number) => new Date(T0.getTime() + ms);
    // A builder that never watched (cron): nothing stalled.
    expect(watchStalledProjects(store, T0)).toEqual([]);
    store.acquireWatchLease("worker", REPO, "inc-a", 60_000, T0);
    expect(watchStalledProjects(store, at(10_000))).toEqual([]);
    // Lapsed while the builder still checks in: both queued tasks wait on it.
    store.touchRunner("worker", at(61_000));
    expect(watchStalledProjects(store, at(61_000))).toEqual([{ repo: REPO, ready: 2 }]);
    // The builder itself stopped checking in: that is "disconnected", not a stalled loop.
    expect(watchStalledProjects(store, at(61_000 + 120_000))).toEqual([]);
  });

  test("a cancelled dependency is a repair, never a calm wait or a claim", () => {
    const blocker = file(store, "t-blocker");
    const dependent = file(store, "t-dependent");
    enroll(store);
    expect(store.addEdge("t-dependent", "t-blocker")).toEqual({ ok: true });
    expect(store.cancelTask("t-blocker", T0, "superseded")).toMatchObject({ ok: true });

    const diagnosis = diagnoseTaskDispatch(store, "t-dependent", T0);
    expect(diagnosis).toMatchObject({
      condition: "waiting",
      code: "terminal-dependency",
      action: "repair-dependency",
      blockerTaskId: "t-blocker",
    });
    expect(diagnosis?.detail).toContain("cancelled");
    expect(diagnoseTaskDispatch(store, "t-dependent", T0, [REPO])).toEqual(diagnosis);
    expect(diagnoseTaskDispatch(store, "t-dependent", T0, [])).toEqual({
      ...diagnosis, blockerTaskId: null, detail: "A task in another project was cancelled before it finished.",
    });
    // Hiding the reference changes only presentation; the actual claim still fails on this dependency.
    expect(taskReadinessBlocker(store, dependent, T0)).toEqual({
      code: "dependency",
      blockerId: "t-blocker",
      blockerState: "cancelled",
      message: "waiting on t-blocker",
    });
    expect(acquireIfReady(store, dependent, "worker", {
      token: TOKEN,
      repo: REPO,
      now: T0,
    })).toEqual({ ok: false, reason: "not-ready", message: "waiting on t-blocker" });

    const snapshot = withDispatchDiagnoses(store, store.chatSnapshot([REPO], T0), T0);
    expect(snapshot.tasks.find(one => one.id === "t-dependent")?.dispatch?.code).toBe("terminal-dependency");
    expect(store.refForId(blocker)?.externalId).toBe("t-blocker");
  });

  test("an automatic backoff states when it will retry", () => {
    const ref = file(store, "t-backoff");
    enroll(store);
    const next = new Date(T0.getTime() + 60_000);
    store.holdOwned({ taskRef: ref, ownerKind: "backoff", ownerId: "attempt-1", reason: "cool down", until: next }, T0);

    expect(diagnoseTaskDispatch(store, "t-backoff", T0)).toMatchObject({
      condition: "retrying",
      code: "retry-scheduled",
      nextAt: next.toISOString(),
      action: null,
    });
  });

  test("an attempt that stopped before its handoff is named in plain words (run 2085)", () => {
    const ref = file(store, "t-handoff");
    enroll(store);
    const claimed = acquireIfReady(store, ref, "worker", { token: TOKEN, repo: REPO, now: T0 });
    if (!claimed.ok) throw new Error(JSON.stringify(claimed));
    const authority = store.routeAuthorityFor(ref, "builder", { provider: "claude", model: null });
    const runId = store.startRun({
      taskRef: ref, leaseId: claimed.claim.leaseId, runner: "worker", branch: "feat/handoff", worktree: "/tmp/wt-handoff", now: T0,
      ...(authority === null || !authority.ok ? {} : { route: authority.stamp }),
    });
    const sealed = finalize(store, claimed.claim.leaseId, {
      kind: "failure", runId, taskId: "t-handoff", failureClass: "no-handoff",
      message: "The agent stopped before handing off; its work was kept and it is being resumed.", worktree: "/tmp/wt-handoff", now: T0,
    });
    expect(sealed).toMatchObject({ ok: true, disposition: "backoff" });
    expect(store.getRun(runId)?.reason).toBe("no-handoff");
    // task show prints both the hold and the dispatch line; the console reads the same diagnosis.
    expect(store.activeHold(ref, T0)?.reason).toMatch(/^The agent stopped before handing off; its work was kept and it is being resumed/);
    expect(diagnoseTaskDispatch(store, "t-handoff", T0)).toMatchObject({
      code: "retry-scheduled",
      detail: expect.stringMatching(/^The agent stopped before handing off; its work was kept and it is being resumed\. It tries again (in under a minute|in \d+ minutes)\.$/),
    });
  });

  test("a scheduled retry names its task's own attempts through the real work index, never another task's builds", () => {
    const mine = file(store, "t-mine");
    const other = file(store, "t-other");
    enroll(store);
    // One failed build on `ref` (a temporary machine problem, which retries), then its backoff lifted so the
    // next can be claimed at once.
    let at = T0.getTime();
    const failOnce = (ref: number, id: string): number => {
      const now = new Date((at += 60_000));
      const claimed = acquireIfReady(store, ref, "worker", { token: TOKEN, repo: REPO, now });
      if (!claimed.ok) throw new Error(JSON.stringify(claimed));
      const authority = store.routeAuthorityFor(ref, "builder", { provider: "claude", model: null });
      const runId = store.startRun({
        taskRef: ref, leaseId: claimed.claim.leaseId, runner: "worker", branch: `feat/${id}`, worktree: `/tmp/wt-${id}`, now,
        ...(authority === null || !authority.ok ? {} : { route: authority.stamp }),
      });
      const sealed = finalize(store, claimed.claim.leaseId, { kind: "failure", runId, taskId: id, failureClass: "retryable-infra",
        message: "A temporary problem stopped it.", worktree: `/tmp/wt-${id}`, now });
      expect(sealed).toMatchObject({ ok: true, disposition: "backoff" });
      return runId;
    };
    const lift = (ref: number): void => { store.handle.prepare("DELETE FROM hold WHERE task_ref = ? AND owner_kind = 'backoff'").run(ref); };
    // Interleaved: the other task's builds sit between this task's, so counting across tasks would be wrong.
    failOnce(other, "t-other"); lift(other);
    const first = failOnce(mine, "t-mine"); lift(mine);
    failOnce(other, "t-other"); lift(other);
    const second = failOnce(mine, "t-mine");
    expect(second).toBeGreaterThan(first + 1);
    const now = new Date(at + 1_000);
    expect(diagnoseTaskDispatch(store, "t-mine", now)).toMatchObject({ code: "retry-scheduled" });
    // Two finished builds, the third waiting: attempt 3 comes next, after attempt 2 (its own second build's id).
    const row = workIndexTask(store, "t-mine", now, { principal: "operator", repos: null, includeUnplaced: true });
    expect(row?.status.detail).toMatch(new RegExp(`^Waiting: Toolroll tries attempt 3 (in under a minute|in \\d+ minutes|soon), after attempt 2 \\(build #${second}\\)\\.$`));
  });

  test("quota diagnosis is read-only and exposes a known reset", () => {
    file(store, "t-quota");
    enroll(store);
    const reset = new Date(T0.getTime() + 60_000);
    store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", reason: "membership window", resetAt: reset }, T0);

    expect(diagnoseTaskDispatch(store, "t-quota", T0)).toMatchObject({
      condition: "retrying",
      code: "provider-quota",
      nextAt: reset.toISOString(),
    });

    const after = new Date(reset.getTime() + 1);
    store.touchRunner("worker", after);
    expect(diagnoseTaskDispatch(store, "t-quota", after)?.code).toBe("ready");
    expect(store.handle.prepare("SELECT state FROM quota").get()?.["state"]).toBe("exhausted");
  });

  test("primary out of quota advances to an approved fallback with capacity, but never an unapproved paid fallback", () => {
    enroll(store);
    const reset = new Date(T0.getTime() + 60 * 60_000);
    // Plan fallback: approved chain with codex:gpt-5.5:plan has capacity when primary claude:sonnet is stamped exhausted.
    expect(setFallbackChain(store, REPO, [{ provider: "codex", model: "gpt-5.5", authMode: "subscription" }], "operator", T0)).toEqual({ ok: true });
    file(store, "t-plan-fb");
    store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", reason: "usage limit reached", resetAt: reset }, T0);
    expect(diagnoseTaskDispatch(store, "t-plan-fb", T0)).toMatchObject({ code: "ready", role: "builder" });

    // Even when reset_at is null (unknown reset time), the approved fallback with capacity still makes the task ready.
    store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", reason: "usage limit reached" }, T0);
    expect(diagnoseTaskDispatch(store, "t-plan-fb", T0)).toMatchObject({ code: "ready", role: "builder" });

    // If the fallback itself is also exhausted, dispatch reports provider-quota.
    store.stampQuota({ runner: "worker", provider: "codex", scope: "gpt-5.5", reason: "usage limit reached", resetAt: reset }, T0);
    expect(diagnoseTaskDispatch(store, "t-plan-fb", T0)).toMatchObject({ code: "provider-quota", condition: "retrying" });

    // Paid fallback without live grant: never advances pre-dispatch.
    store.clearQuota("worker", "codex", "gpt-5.5");
    expect(setFallbackChain(store, REPO, [{ provider: "claude", model: "opus", authMode: "api-key" }], "operator", T0)).toEqual({ ok: true });
    file(store, "t-paid-fb");
    store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", reason: "usage limit reached", resetAt: reset }, T0);
    expect(diagnoseTaskDispatch(store, "t-paid-fb", T0)).toMatchObject({ code: "provider-quota", condition: "retrying" });

    // Once the operator enables the paid grant, the approved API-key fallback is ready (not blocked by subscription quota).
    expect(setPaidGrant(store, REPO, true, "operator", T0)).toEqual({ ok: true });
    expect(diagnoseTaskDispatch(store, "t-paid-fb", T0)).toMatchObject({ code: "ready", role: "builder" });
  });

  test("no fallback: an agent whose own reading says its plan is used up stalls in one sentence until the reset, never into strikes", () => {
    file(store, "t-out");
    enroll(store);
    const reset = new Date(T0.getTime() + 3 * 86_400_000);
    store.recordProviderLimits({ provider: "claude", plan: "max", windows: [
      { window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: new Date(T0.getTime() + 3_600_000).toISOString(), reached: true },
      { window: "seven_day", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset.toISOString(), reached: true },
    ] }, T0);
    expect(diagnoseTaskDispatch(store, "t-out", T0)).toMatchObject({
      code: "provider-quota", condition: "retrying", nextAt: reset.toISOString(),
      summary: expect.stringMatching(/^sonnet is out of weekly quota until .+; add a fallback$/), detail: "It starts again by itself when the quota resets.",
    });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM quota").get()?.["n"]).toBe(0);
    expect(store.lookupRef("t-out")?.strikes).toBe(0);
    const after = new Date(reset.getTime() + 1);
    store.touchRunner("worker", after);
    expect(diagnoseTaskDispatch(store, "t-out", after)?.code).toBe("ready");
  });

  test("outOfQuota reads the window that binds the exact agent and ignores subscription limits for api-key entries", () => {
    const reset = new Date(T0.getTime() + 2 * 86_400_000).toISOString();
    store.recordProviderLimits({ provider: "antigravity", plan: null, partial: true, windows: [{ window: "seven_day", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset, reached: true }] }, T0);
    expect(outOfQuota(store, { provider: "antigravity", model: "gemini-3-pro" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    // A versionless Gemini id (and its effort variant) is a Gemini model: Gemini windows, never partner quota.
    expect(outOfQuota(store, { provider: "antigravity", model: "gemini-helium" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "antigravity", model: "gemini-helium-xhigh" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "antigravity", model: "claude-opus-4" }, T0)).toBeNull();
    expect(outOfQuota(store, { provider: "antigravity", model: "gemini-3-pro", authMode: "api-key" }, T0)).toBeNull();
    expect(quotaStallWords("gemini-3-pro", { window: "weekly", resetAt: reset }, T0, "UTC")).toBe("gemini-3-pro is out of weekly quota until Sep 10 16:00; add a fallback");
    expect(quotaStallWords("gemini-3-pro", { window: null, resetAt: null }, T0)).toBe("gemini-3-pro is out of quota until it resets; add a fallback");
    store.recordProviderLimits({ provider: "antigravity", plan: null, partial: true, windows: [{ window: "seven_day_partner", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset, reached: true }] }, T0);
    expect(outOfQuota(store, { provider: "antigravity", model: "claude-opus-4" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "antigravity", model: "gemini-helium" }, new Date(Date.parse(reset) + 1))).toBeNull();
    expect(outOfQuota(store, { provider: "antigravity", model: "gemini-3-pro" }, new Date(Date.parse(reset) + 1))).toBeNull();
  });

  test("Claude model-specific windows bind only their model family while shared plan windows bind every Claude model", () => {
    const reset = new Date(T0.getTime() + 2 * 86_400_000).toISOString();
    // Opus-only weekly exhaustion blocks Opus models, never Sonnet or Haiku.
    store.recordProviderLimits({ provider: "claude", plan: "max", windows: [
      { window: "seven_day_opus", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset, reached: true },
    ] }, T0);
    expect(outOfQuota(store, { provider: "claude", model: "opus", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "claude", model: "claude-opus-4-6", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "claude", model: "sonnet", authMode: "subscription" }, T0)).toBeNull();
    expect(outOfQuota(store, { provider: "claude", model: "claude-sonnet-4-6", authMode: "subscription" }, T0)).toBeNull();
    expect(outOfQuota(store, { provider: "claude", model: "haiku", authMode: "subscription" }, T0)).toBeNull();

    // Opus base with an approved Sonnet fallback reports ready when only seven_day_opus is exhausted.
    store.setPhaseConfig("installation", "build", "claude", "opus", "test", T0);
    enroll(store);
    expect(setFallbackChain(store, REPO, [{ provider: "claude", model: "sonnet", authMode: "subscription" }], "operator", T0)).toEqual({ ok: true });
    file(store, "t-opus-to-sonnet");
    expect(diagnoseTaskDispatch(store, "t-opus-to-sonnet", T0)).toMatchObject({ code: "ready", role: "builder" });

    // Sonnet-only weekly exhaustion blocks Sonnet models, never Opus.
    store.recordProviderLimits({ provider: "claude", plan: "max", windows: [
      { window: "seven_day_sonnet", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset, reached: true },
    ] }, T0);
    expect(outOfQuota(store, { provider: "claude", model: "sonnet", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "claude", model: "claude-sonnet-4-6", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "claude", model: "opus", authMode: "subscription" }, T0)).toBeNull();
    expect(outOfQuota(store, { provider: "claude", model: "claude-opus-4-6", authMode: "subscription" }, T0)).toBeNull();

    // Shared plan windows (five_hour / seven_day) still bind every Claude model.
    store.recordProviderLimits({ provider: "claude", plan: "max", windows: [
      { window: "seven_day", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset, reached: true },
    ] }, T0);
    expect(outOfQuota(store, { provider: "claude", model: "opus", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "claude", model: "sonnet", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(outOfQuota(store, { provider: "claude", model: "haiku", authMode: "subscription" }, T0)).toEqual({ window: "weekly", resetAt: reset });
    expect(diagnoseTaskDispatch(store, "t-opus-to-sonnet", T0)).toMatchObject({ code: "provider-quota", condition: "retrying" });
  });

  test("API-key base builds do not inherit subscription quota exhaustion in diagnosis", () => {
    enroll(store);
    file(store, "t-apikey-base");
    const reset = new Date(T0.getTime() + 2 * 86_400_000);
    store.recordProviderLimits({ provider: "claude", plan: "max", windows: [
      { window: "seven_day", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset.toISOString(), reached: true },
    ] }, T0);
    store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", authMode: "subscription", reason: "usage limit reached", resetAt: reset }, T0);

    // Under subscription mode, the base build is blocked.
    expect(diagnoseTaskDispatch(store, "t-apikey-base", T0)).toMatchObject({ code: "provider-quota", condition: "retrying" });

    // Under API-key mode, subscription exhaustion does not block the base build.
    expect(setAuthMode("claude", "api-key")).toEqual({ ok: true });
    try {
      expect(diagnoseTaskDispatch(store, "t-apikey-base", T0)).toMatchObject({ code: "ready", role: "builder" });
      // An explicit API-key runner quota row DOES still block it.
      store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", authMode: "api-key", reason: "api rate limit", resetAt: reset }, T0);
      expect(diagnoseTaskDispatch(store, "t-apikey-base", T0)).toMatchObject({ code: "provider-quota", condition: "retrying" });
    } finally {
      setAuthMode("claude", "subscription");
    }
  });

  test("\"No coding agent is signed in\" is only the first run's wait: anything routed, or an observation that proves no sign-out, keeps its own answer", () => {
    // A first run: no models chosen yet, ever (this file's fixture sets some; a fresh install has none).
    store.handle.exec("DELETE FROM phase_config; DELETE FROM models_generation;");
    enroll(store);
    const seen = (claude: { reason: string; probe: string }) => store.recordProviderReadiness("worker", [
      { provider: "claude", state: "unavailable", ...claude },
      { provider: "codex", state: "unavailable", reason: "`codex` is not installed on this runner's PATH", probe: "path" },
    ], T0);
    const missing = { reason: "`claude` is not installed on this runner's PATH", probe: "path" };
    store.createTask({ id: "t-first", title: "first" }, T0);
    const first = store.refFor("built-in", "t-first").id;
    store.placeTask(first, REPO);
    store.requestPlan(first, T0);
    seen(missing);
    expect(diagnoseTaskDispatch(store, "t-first", T0)?.summary).toBe("No coding agent is signed in");
    seen({ reason: "`claude auth status` says not logged in", probe: "login" });
    expect(diagnoseTaskDispatch(store, "t-first", T0)?.detail).toBe("No coding agent is signed in. Run `claude auth login`, then it starts by itself.");
    // A version check that failed or timed out, or an attested range missed, proves nothing about a sign-in.
    for (const reason of ["`claude --version` exited 1", "`claude --version` timed out", "installed claude 9.0.0 is outside this build's attested range"]) {
      seen({ reason, probe: "version" });
      expect(diagnoseTaskDispatch(store, "t-first", T0), reason).toMatchObject({ code: "planning-ready" });
    }
    seen(missing);
    // Models chosen: the planner has a route, and its provider's own blocker answers, never this one.
    for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    expect(diagnoseTaskDispatch(store, "t-first", T0)?.summary).not.toBe("No coding agent is signed in");
    // An approved build keeps its own wait: here, the usage limit with its reset.
    file(store, "t-quota");
    store.stampQuota({ runner: "worker", provider: "claude", scope: "sonnet", reason: "membership window", resetAt: new Date(T0.getTime() + 60_000) }, T0);
    expect(diagnoseTaskDispatch(store, "t-quota", T0)).toMatchObject({ code: "provider-quota", summary: expect.stringMatching(/^sonnet is out of 5-hour quota until .+; add a fallback$/) });
  });

  test("an ACP build agent with no recorded check on any free builder diagnoses agent-not-checked with the path to enable it", () => {
    store.setPhaseConfig("installation", "build", "antigravity", "gemini-3-pro", "test", T0);
    enroll(store);
    file(store, "t-acp");
    const before = diagnoseTaskDispatch(store, "t-acp", T0);
    expect(before).toMatchObject({
      code: "agent-not-checked",
      condition: "waiting",
      action: "repair-capability",
      role: "builder",
    });
    expect(before?.detail).toContain("Gemini isn't enabled on worker. Open Settings → Agents");
    const launch = { file: "/opt/bin/agy", prefix: [], bindings: [{ role: "launcher" as const, path: "/opt/bin/agy", sha256: "a".repeat(64), dev: 1, ino: 2, ctimeMs: 3, size: 4 }] };
    store.recordAcpAttestation({
      provider: "antigravity", runner: "worker", launch,
      agent: { name: "Antigravity", version: "1.5" }, cliVersion: "1.5",
      models: ["gemini-3-pro"], checks: ["session-ok", "session-stop"], recordedBy: "operator",
    }, T0);
    expect(diagnoseTaskDispatch(store, "t-acp", T0)).toMatchObject({ code: "ready", condition: "retrying" });
  });
});

describe("retryWhenWords: when a backed-off task tries again, in words", () => {
  const now = new Date("2026-11-04T10:15:00.000Z");
  const at = (ms: number) => new Date(now.getTime() + ms).toISOString();
  test("soon, minutes, later today, tomorrow, further out; never a raw stamp", () => {
    expect(retryWhenWords(at(20_000), now)).toBe("in under a minute");
    expect(retryWhenWords(at(-5_000), now)).toBe("in under a minute");
    expect(retryWhenWords(at(5 * 60_000 + 22_591), now)).toBe("in 6 minutes");
    // Later on: this computer's own time, never UTC's (a usage limit's reset reads the same way).
    expect(retryWhenWords(at(3 * 3_600_000), now, "UTC")).toBe("at 13:15");
    expect(retryWhenWords(at(20 * 3_600_000), now, "UTC")).toBe("tomorrow at 06:15");
    expect(retryWhenWords(at(5 * 86_400_000), now, "UTC")).toBe("on Nov 9 10:15");
    expect(retryWhenWords(at(3 * 3_600_000), now, "America/Los_Angeles")).toBe("at 05:15");
    for (const ms of [3 * 3_600_000, 20 * 3_600_000, 5 * 86_400_000]) expect(retryWhenWords(at(ms), now, "Europe/Berlin")).not.toContain("UTC");
    expect(retryWhenWords("not a time", now)).toBe("soon");
    for (const ms of [20_000, 6 * 60_000, 3 * 3_600_000, 5 * 86_400_000]) expect(retryWhenWords(at(ms), now)).not.toMatch(/\dT\d|Z$/);
  });
});
