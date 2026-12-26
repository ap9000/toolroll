/**
 * Slice 4 unit & integration tests: `project_review_check` approval/revocation/digest revalidation,
 * `validateReviewCheckTargets`, `createRunReviewCheckTool` (shell vs files, limits, receipts, inconclusive,
 * separation from `verificationEvidence`), UI (`POST /settings/checks`), and CLI (`verify review-check`).
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  approveReviewCheck,
  createRunReviewCheckTool,
  listReviewChecks,
  liveReviewCheck,
  reviewChecksToRenew,
  reviewCheckStillApproved,
  revokeReviewCheck,
  REVIEW_CHECK_MAX_CALLS,
  validateReviewCheckTargets,
} from "./review-checks.js";
import { startReviewBroker } from "./review-broker.js";
import { openStore, type Store } from "./store.js";
import { addApprover, approve, propose } from "./scope.js";
import { register } from "./runner.js";
import { storeEvidence } from "./evidence.js";
import { verificationEvidence } from "./verification-evidence.js";
import { runOperate } from "./operate.js";
import { buildChecksSections } from "./server/settings.js";

const T0 = new Date("2026-12-10T20:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

const dirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) {
    try { s.close(); } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(prefix = "so-s4-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function makeRepoWithWorktree(files: Record<string, string>) {
  const root = scratch("so-s4-wt-");
  const repo = join(root, "repo");
  const pool = join(root, "review-worktrees");
  mkdirSync(repo, { recursive: true });
  mkdirSync(pool, { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@example.com",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@example.com",
    },
  }).trim();
  git(repo, "init", "-q", "-b", "main");
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const head = git(repo, "rev-parse", "HEAD");
  const checkout = join(pool, "review-1-test");
  git(repo, "worktree", "add", "--detach", checkout, head);
  return { root, repo, pool, checkout, head, git };
}

async function callTool(url: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const json = await res.json() as { result?: { isError?: boolean; content?: { text?: string }[] } };
  const text = json.result?.content?.[0]?.text ?? "";
  return { isError: json.result?.isError === true, text, parsed: JSON.parse(text) as Record<string, unknown> };
}

describe("Slice 4: approval contract, target validation & broker run_review_check", () => {
  test("approve, re-verify digest, revoke, and refuse shell binaries in files suites", () => {
    const dir = scratch("so-s4-contract-");
    const store = openStore(join(dir, "orders.db"));
    stores.push(store);
    const repo = "/repos/demo";

    const badShellBin = approveReviewCheck(store, {
      repo,
      commandId: "bad-files",
      kind: "files",
      binary: "/bin/sh",
      baseArgs: ["-c"],
      targetGlobs: ["test/*.test.mjs"],
      maxFiles: 5,
      setupPolicy: "none",
      timeoutMs: 30_000,
      approvedBy: "alex",
    }, T0);
    expect(badShellBin.ok).toBe(false);

    const okShell = approveReviewCheck(store, {
      repo,
      commandId: "quick",
      kind: "shell",
      command: "node -e 'console.log(1)'",
      setupPolicy: "none",
      timeoutMs: 30_000,
      approvedBy: "alex",
    }, T0);
    expect(okShell.ok).toBe(true);
    if (!okShell.ok) return;

    const live = liveReviewCheck(store, repo, "quick");
    expect(live?.commandId).toBe("quick");
    expect(live?.purpose).toBe("review-only");
    expect(listReviewChecks(store, repo)).toHaveLength(1);

    // A person who approved the former offline terms never approved an open network.
    const { commandId, kind, command, binary, baseArgs, targetGlobs, maxFiles, setupPolicy, timeoutMs, purpose } = okShell.check;
    const prior = createHash("sha256").update(JSON.stringify({ version: 1, repo, commandId, kind, command, binary,
      baseArgs, targetGlobs, maxFiles, setupPolicy, timeoutMs, purpose })).digest("hex");
    const setDigest = store.handle.prepare("UPDATE project_review_check SET digest = ? WHERE id = ?");
    setDigest.run(prior, okShell.check.id);
    expect(liveReviewCheck(store, repo, "quick")).toBeNull();
    expect(listReviewChecks(store, repo)).toEqual([]);
    expect(reviewCheckStillApproved(store, okShell.check)).toBe(false);
    expect(reviewChecksToRenew(store, repo)).toEqual(["quick"]);
    setDigest.run(okShell.check.digest, okShell.check.id);

    // Tampered DB digest fails closed!
    store.handle.prepare("UPDATE project_review_check SET command = 'echo tampered' WHERE repo = ? AND command_id = 'quick'").run(repo);
    expect(liveReviewCheck(store, repo, "quick")).toBeNull();

    // Restore and revoke
    store.handle.prepare("UPDATE project_review_check SET command = ? WHERE repo = ? AND command_id = 'quick'").run(okShell.check.command, repo);
    expect(liveReviewCheck(store, repo, "quick")).not.toBeNull();
    expect(revokeReviewCheck(store, repo, "quick", "alex", at(1))).toBe(true);
    expect(liveReviewCheck(store, repo, "quick")).toBeNull();
  });

  test("validateReviewCheckTargets refuses leading -, symlinks, traversal, .git, glob misses, and >maxFiles", () => {
    const dir = scratch("so-s4-targets-");
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "secret");
    const checkout = join(dir, "checkout");
    mkdirSync(join(checkout, "test"), { recursive: true });
    mkdirSync(join(checkout, ".git"), { recursive: true });
    writeFileSync(join(checkout, "test/ok.test.mjs"), "console.log('ok');\n");
    writeFileSync(join(checkout, "test/other.js"), "console.log('other');\n");
    writeFileSync(join(checkout, ".git/config"), "[core]\n");
    symlinkSync(outside, join(checkout, "test/link.test.mjs"));

    expect(validateReviewCheckTargets(checkout, ["test/ok.test.mjs"], ["test/*.test.mjs"], 5)).toEqual({
      ok: true,
      paths: ["test/ok.test.mjs"],
    });
    expect(validateReviewCheckTargets(checkout, ["-e"], ["*"], 5).ok).toBe(false);
    expect(validateReviewCheckTargets(checkout, ["test/link.test.mjs"], ["test/*.test.mjs"], 5).ok).toBe(false);
    expect(validateReviewCheckTargets(checkout, ["../outside.txt"], ["**/*"], 5).ok).toBe(false);
    expect(validateReviewCheckTargets(checkout, [".git/config"], ["**/*"], 5).ok).toBe(false);
    expect(validateReviewCheckTargets(checkout, ["test/other.js"], ["test/*.test.mjs"], 5).ok).toBe(false);
    expect(validateReviewCheckTargets(checkout, ["test/ok.test.mjs", "test/ok.test.mjs"], ["test/*.test.mjs"], 5).ok).toBe(false);
    expect(validateReviewCheckTargets(checkout, ["test/ok.test.mjs"], ["test/*.test.mjs"], 0).ok).toBe(false);
  });

  test("run_review_check executes approved shell/files suites, enforces 6-call cap, redacts+fences output, writes broker receipts, and never touches verificationEvidence", async () => {
    const env = makeRepoWithWorktree({
      "test/pass.test.mjs": "process.stdout.write('PASS_TOKEN_OK\\n');\n",
      "test/fail.test.mjs": "process.stderr.write('FAIL_REASON\\n'); process.exit(2);\n",
      "test/write-checkout.test.mjs": "import { writeFileSync } from 'node:fs'; writeFileSync('dirty.txt', 'nope');\n",
    });
    const dbDir = join(env.root, "state");
    const evidenceRoot = join(dbDir, "evidence");
    mkdirSync(evidenceRoot, { recursive: true });
    const store = openStore(join(dbDir, "orders.db"));
    stores.push(store);

    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("approver");
    for (const p of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", p, "claude", "sonnet", "alex", T0);
    register(store, { name: "w1", host: "test", capacity: 2, repos: [env.repo], now: T0, newToken: () => "tok-w1" });
    store.createTask({ id: "t-rc", title: "Review check test" }, T0);
    store.placeTask(store.lookupRef("t-rc")!.id, env.repo);
    propose(store, { taskId: "t-rc", goal: "Test review check", acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: T0 });
    approve(store, "t-rc", "alex", T0, store.getScope("t-rc")!.digest, alex.token);
    const ref = store.lookupRef("t-rc")!;
    const auth = store.routeAuthorityFor(ref.id, "builder");
    if (!auth?.ok) throw new Error("auth");
    const sourceRun = store.startRun({ taskRef: ref.id, leaseId: "l1", runner: "w1", branch: "so/t-rc", worktree: env.repo, route: auth.stamp, now: T0 });
    store.stampRun(sourceRun, { scopeDigest: store.getScope("t-rc")!.digest, baseRevision: env.head });
    storeEvidence(store, evidenceRoot, sourceRun, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/a b/a\n"), "git diff", T0, { captureStatus: "ok" });
    store.recordOutcomeFacts(sourceRun, { headRevision: env.head, handoff: "Done" });
    store.finishRun(sourceRun, { outcome: "built", committed: true, now: T0 });
    const ask = store.requestReview(sourceRun, "automatic review", at(1), undefined, "automatic", "primary", true);
    if (!ask.ok) throw new Error(`requestReview: ${ask.reason}`);
    const admitted = store.admitReview(ask.id, { runner: "w1", token: "tok-w1", provider: "claude", model: "sonnet" }, at(1));
    if (!admitted.ok) throw new Error(`admitReview: ${admitted.reason}`);
    const reviewerRun = admitted.reviewerRunId;

    // Approve one shell suite and one files suite
    expect(approveReviewCheck(store, {
      repo: env.repo,
      commandId: "quick",
      kind: "shell",
      command: `${process.execPath} test/pass.test.mjs`,
      setupPolicy: "none",
      timeoutMs: 30_000,
      approvedBy: "alex",
    }, T0).ok).toBe(true);
    expect(approveReviewCheck(store, {
      repo: env.repo,
      commandId: "unit",
      kind: "files",
      binary: process.execPath,
      baseArgs: [],
      targetGlobs: ["test/*.test.mjs"],
      maxFiles: 3,
      setupPolicy: "none",
      timeoutMs: 30_000,
      approvedBy: "alex",
    }, T0).ok).toBe(true);

    const tool = createRunReviewCheckTool({
      store,
      repo: env.repo,
      checkout: env.checkout,
      poolRoot: env.pool,
      head: env.head,
      reviewerRunId: reviewerRun,
      sourceRunId: sourceRun,
      clock: () => at(2),
      evidenceRoot,
    });
    const broker = await startReviewBroker({ checkout: env.checkout, head: env.head, extraTools: [tool] });
    try {
      // 1. Passing shell suite (0 caller args)
      const r1 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(r1.isError).toBe(false);
      expect(r1.parsed).toMatchObject({ commandId: "quick", head: env.head, status: "passed", exitCode: 0, timedOut: false });
      expect(String(r1.parsed["excerpt"])).toMatch(/^\| PASS_TOKEN_OK/m);

      // 2. Shell suite refuses caller targets!
      const r2 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick", targets: ["test/pass.test.mjs"] });
      expect(r2.parsed).toMatchObject({ status: "refused" });

      // 3. Passing files suite
      const r3 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "unit", targets: ["test/pass.test.mjs"] });
      expect(r3.parsed).toMatchObject({ commandId: "unit", head: env.head, status: "passed", exitCode: 0 });

      // 4. Failing files suite records failed receipt
      const r4 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "unit", targets: ["test/fail.test.mjs"] });
      expect(r4.parsed).toMatchObject({ status: "failed", exitCode: 2 });

      // 5. Write-needing test fails in read-only sandbox and records inconclusive (never passed!)
      const r5 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "unit", targets: ["test/write-checkout.test.mjs"] });
      expect(r5.parsed["status"]).toBe("inconclusive");

      // 6. Unconfigured suite records inconclusive
      const r6 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "missing" });
      expect(r6.parsed["status"]).toBe("inconclusive");

      // 7. 7th call hits REVIEW_CHECK_MAX_CALLS (6) cap and refuses
      expect(REVIEW_CHECK_MAX_CALLS).toBe(6);
      const r7 = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(r7.parsed["status"]).toBe("refused");

      // Verify broker receipts are in review_check_receipt and NEVER touch verificationEvidence!
      const receipts = store.handle.prepare("SELECT command_id, head, status, approval_digest FROM review_check_receipt WHERE reviewer_run = ? ORDER BY id").all(reviewerRun);
      expect(receipts.length).toBe(7);
      const ev = verificationEvidence(store, evidenceRoot, sourceRun);
      expect(ev.ok ? ev.bytes : null).toBeNull();
      expect(store.artifactsFor(sourceRun).some(a => a.key.endsWith("verification-receipt.json"))).toBe(false);
    } finally {
      broker.close();
    }
  });

  test("CLI verify review-check set/list/revoke and settings UI sections work cleanly", async () => {
    const dir = scratch("so-s4-cli-");
    const db = join(dir, "orders.db");
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const store = openStore(db);
    stores.push(store);
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("approver");
    store.close();

    const runCli = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runOperate("verify", args, line => lines.push(line), { databaseFile: db, now: T0 });
      return { code, out: lines.join("\n") };
    };

    const setShell = await runCli("review-check", "set", "--repo", repo, "--id", "quick", "--command", "npm test", "--as", "alex", "--token", alex.token, "--json");
    expect(setShell.code).toBe(0);
    const listed = await runCli("review-check", "list", "--repo", repo, "--json");
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.out).checks).toHaveLength(1);

    const reopened = openStore(db);
    stores.push(reopened);
    const sections = buildChecksSections(repo, true, "full", null, null, null, true, false, false, false, listReviewChecks(reopened, repo));
    expect(sections.some(s => s.id === "review-checks")).toBe(true);
    reopened.close();

    const revoked = await runCli("review-check", "revoke", "--repo", repo, "--id", "quick", "--as", "alex", "--token", alex.token, "--json");
    expect(revoked.code).toBe(0);
    const listedAfter = await runCli("review-check", "list", "--repo", repo, "--json");
    expect(JSON.parse(listedAfter.out).checks).toHaveLength(0);
  });

  test("B5: revoking, replacing, or tampering an approval during async preparation refuses immediately before spawn", async () => {
    const env = makeRepoWithWorktree({
      "test/canary.test.mjs": "process.stdout.write('CACHED_COMMAND_EXECUTED\\n');\n",
    });
    const dbDir = join(env.root, "state");
    const evidenceRoot = join(dbDir, "evidence");
    mkdirSync(evidenceRoot, { recursive: true });
    const store = openStore(join(dbDir, "orders.db"));
    stores.push(store);

    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("approver");
    for (const p of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", p, "claude", "sonnet", "alex", T0);
    register(store, { name: "w1", host: "test", capacity: 2, repos: [env.repo], now: T0, newToken: () => "tok-w1" });
    store.createTask({ id: "t-b5", title: "B5 TOCTOU test" }, T0);
    store.placeTask(store.lookupRef("t-b5")!.id, env.repo);
    propose(store, { taskId: "t-b5", goal: "Test pre-spawn revalidation", acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: T0 });
    approve(store, "t-b5", "alex", T0, store.getScope("t-b5")!.digest, alex.token);
    const ref = store.lookupRef("t-b5")!;
    const auth = store.routeAuthorityFor(ref.id, "builder");
    if (!auth?.ok) throw new Error("auth");
    const sourceRun = store.startRun({ taskRef: ref.id, leaseId: "l-b5", runner: "w1", branch: "so/t-b5", worktree: env.repo, route: auth.stamp, now: T0 });
    store.stampRun(sourceRun, { scopeDigest: store.getScope("t-b5")!.digest, baseRevision: env.head });
    storeEvidence(store, evidenceRoot, sourceRun, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/a b/a\n"), "git diff", T0, { captureStatus: "ok" });
    store.recordOutcomeFacts(sourceRun, { headRevision: env.head, handoff: "Done" });
    store.finishRun(sourceRun, { outcome: "built", committed: true, now: T0 });
    const ask = store.requestReview(sourceRun, "automatic review", at(1), undefined, "automatic", "primary", true);
    if (!ask.ok) throw new Error(`requestReview: ${ask.reason}`);
    const admitted = store.admitReview(ask.id, { runner: "w1", token: "tok-w1", provider: "claude", model: "sonnet" }, at(1));
    if (!admitted.ok) throw new Error(`admitReview: ${admitted.reason}`);
    const reviewerRun = admitted.reviewerRunId;

    const approveSuite = (command: string, sec: number) => {
      const res = approveReviewCheck(store, {
        repo: env.repo,
        commandId: "quick",
        kind: "shell",
        command,
        setupPolicy: "none",
        timeoutMs: 30_000,
        approvedBy: "alex",
      }, at(sec));
      if (!res.ok) throw new Error(res.problem);
      return res.check;
    };

    let onBeforeRevalidate: (() => void) | null = null;
    const tool = createRunReviewCheckTool({
      store,
      repo: env.repo,
      checkout: env.checkout,
      poolRoot: env.pool,
      head: env.head,
      reviewerRunId: reviewerRun,
      sourceRunId: sourceRun,
      clock: () => at(10),
      evidenceRoot,
      beforeSpawnRevalidate: () => {
        onBeforeRevalidate?.();
      },
    });
    const broker = await startReviewBroker({ checkout: env.checkout, head: env.head, extraTools: [tool] });
    try {
      // 1. Deterministic revocation during preparation (after liveReviewCheck + git + prepareProtectedStorage, right before spawn):
      const suite1 = approveSuite(`${process.execPath} test/canary.test.mjs`, 2);
      expect(reviewCheckStillApproved(store, suite1)).toBe(true);
      onBeforeRevalidate = () => {
        expect(revokeReviewCheck(store, env.repo, "quick", "alex", at(3))).toBe(true);
      };
      const revokedRes = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(revokedRes.isError).toBe(true);
      expect(revokedRes.parsed["status"]).toBe("refused");
      expect(String(revokedRes.parsed["reason"] ?? "")).toMatch(/revoked or changed/i);
      expect(JSON.stringify(revokedRes.parsed)).not.toContain("CACHED_COMMAND_EXECUTED");

      // 2. Deterministic replacement with a new suite/digest during preparation:
      const suite2 = approveSuite(`${process.execPath} test/canary.test.mjs`, 4);
      onBeforeRevalidate = () => {
        approveSuite("echo REPLACED_SUITE", 5);
      };
      const replacedRes = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(replacedRes.isError).toBe(true);
      expect(replacedRes.parsed["status"]).toBe("refused");
      expect(JSON.stringify(replacedRes.parsed)).not.toContain("CACHED_COMMAND_EXECUTED");
      expect(JSON.stringify(replacedRes.parsed)).not.toContain("REPLACED_SUITE");
      expect(reviewCheckStillApproved(store, suite2)).toBe(false);

      // 3. Deterministic re-approval of the same command (new row ID) during preparation -> exact row ID mismatch refuses!
      const suite3 = approveSuite(`${process.execPath} test/canary.test.mjs`, 6);
      onBeforeRevalidate = () => {
        const reapproved = approveSuite(`${process.execPath} test/canary.test.mjs`, 7);
        expect(reapproved.id).not.toBe(suite3.id);
      };
      const reapprovedRes = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(reapprovedRes.isError).toBe(true);
      expect(reapprovedRes.parsed["status"]).toBe("refused");
      expect(JSON.stringify(reapprovedRes.parsed)).not.toContain("CACHED_COMMAND_EXECUTED");

      // 4. Deterministic project (`repo`) or digest tamper during preparation -> refuses!
      const suite4 = approveSuite(`${process.execPath} test/canary.test.mjs`, 8);
      onBeforeRevalidate = () => {
        store.handle.prepare("UPDATE project_review_check SET repo = '/other/repo' WHERE id = ?").run(suite4.id);
      };
      const tamperedRepoRes = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(tamperedRepoRes.isError).toBe(true);
      expect(tamperedRepoRes.parsed["status"]).toBe("refused");
      expect(JSON.stringify(tamperedRepoRes.parsed)).not.toContain("CACHED_COMMAND_EXECUTED");

      // 5. Positive control: unchanged approval executes cleanly and records `passed`.
      approveSuite(`${process.execPath} test/canary.test.mjs`, 9);
      onBeforeRevalidate = null;
      const okRes = await callTool(broker.url, broker.token, "run_review_check", { commandId: "quick" });
      expect(okRes.isError).toBeFalsy();
      expect(okRes.parsed["status"]).toBe("passed");
      expect(String(okRes.parsed["excerpt"] ?? "")).toContain("CACHED_COMMAND_EXECUTED");

      const receipts = store.handle.prepare("SELECT status FROM review_check_receipt WHERE reviewer_run = ? ORDER BY id")
        .all(reviewerRun) as { status: string }[];
      expect(receipts.map(r => r.status)).toEqual(["refused", "refused", "refused", "refused", "passed"]);
    } finally {
      broker.close();
    }
  });
});
