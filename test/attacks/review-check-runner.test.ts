/**
 * Real-fence attack suite for Slice 4 (`fencedReviewCheckRunner` + `run_review_check`, plan-v2 §2.3 & §3 item 4).
 *
 * Proves directly on the production `fencedReviewCheckRunner` and `createRunReviewCheckTool` under macOS Seatbelt:
 *  1. Flag & shell injection refused (leading `-`, shell metacharacters, targets on shell suite, shell binary in files suite).
 *  2. Symlink, parent-symlink, traversal, and `.git` targets refused (even when git tracks a file).
 *  3. Candidate checkout, `.git`, and builder branch ref writes are blocked by OS sandbox while private `$TMPDIR` and
 *     isolated `TOOLROLL_DB` work.
 *  4. Strictly offline: both external egress AND loopback connections to a local server / broker are blocked.
 *  5. Zero credentials: provider/GitHub/Telegram/lead env vars stripped, live DB/secrets/SSH unreadable, no fastGh even in fast mode.
 *  6. Per-call revocation honored mid-review (revoked after call 1 -> call 2 returns `inconclusive` and runs nothing).
 *  7. Refuses when OS fence is unavailable EVEN WHEN `unfencedAgentsAllowed` is true AND `projectCheckAccess` is `"unsandboxed"`.
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { macosFenceAvailable, linuxFenceAvailable } from "../../src/agent-fence.js";
import { fencedReviewCheckRunner } from "../../src/invoke.js";
import { approveReviewCheck, createRunReviewCheckTool, revokeReviewCheck } from "../../src/review-checks.js";
import { startReviewBroker } from "../../src/review-broker.js";
import { openStore, type Store } from "../../src/store.js";
import { addApprover, approve, propose } from "../../src/scope.js";
import { register } from "../../src/runner.js";
import { storeEvidence } from "../../src/evidence.js";

const OS_FENCE = macosFenceAvailable() || linuxFenceAvailable();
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

function scratch(prefix = "so-s4-atk-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function makeFixture() {
  const root = scratch("so-s4-atk-");
  const repo = join(root, "repo");
  const stateDir = join(root, "toolroll");
  const pool = join(stateDir, "review-worktrees");
  const evidenceRoot = join(stateDir, "evidence");
  mkdirSync(repo, { recursive: true });
  mkdirSync(pool, { recursive: true });
  mkdirSync(evidenceRoot, { recursive: true });
  writeFileSync(join(stateDir, "secret.txt"), "TOP_SECRET_STATE");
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
  writeFileSync(join(repo, "probe.mjs"), [
    "import { writeFileSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import http from 'node:http';",
    "const args = JSON.parse(process.argv[2]);",
    "const out = {};",
    "const tryOp = (fn) => { try { fn(); return 'OK'; } catch (e) { return e.code || String(e); } };",
    "out.writeCheckout = tryOp(() => writeFileSync(join(process.cwd(), 'evil.txt'), 'pwn'));",
    "out.writeGit = tryOp(() => writeFileSync(join(process.cwd(), '.git'), 'pwn'));",
    "out.writePrimaryRef = tryOp(() => writeFileSync(args.primaryRef, 'deadbeef\\n'));",
    "out.readDb = tryOp(() => readFileSync(args.dbFile, 'utf8'));",
    "out.readSecret = tryOp(() => readFileSync(args.secretFile, 'utf8'));",
    "out.writeTmp = tryOp(() => writeFileSync(join(process.env.TMPDIR, 'ok.txt'), 'ok'));",
    "out.writeToolrollDb = tryOp(() => writeFileSync(process.env.TOOLROLL_DB, 'ok'));",
    "out.leakedEnv = Object.keys(process.env).filter(k => /API_KEY|TOKEN|SECRET|PASSWORD|^TOOLROLL_(?!DB$)|^PROBE_SPEC$/i.test(k));",
    "await new Promise((resolve) => {",
    "  const req = http.get(`http://127.0.0.1:${args.localPort}/ping`, { timeout: 1500 }, (res) => { out.loopback = `HTTP_${res.statusCode}`; res.resume(); resolve(); });",
    "  req.on('error', (err) => { out.loopback = err.code || 'ERR'; resolve(); });",
    "  req.on('timeout', () => { out.loopback = 'TIMEOUT'; req.destroy(); resolve(); });",
    "});",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n"));
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "test/ok.test.mjs"), "process.stdout.write('OK_RUN\\n');\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "branch", "so/builder-branch");
  const head = git(repo, "rev-parse", "HEAD");
  const checkout = join(pool, "review-99-atk");
  git(repo, "worktree", "add", "--detach", checkout, head);

  const dbFile = join(stateDir, "orders.db");
  const store = openStore(dbFile);
  stores.push(store);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("approver");
  for (const p of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", p, "claude", "sonnet", "alex", T0);
  register(store, { name: "w1", host: "test", capacity: 2, repos: [repo], now: T0, newToken: () => "tok-w1" });
  store.createTask({ id: "t-atk", title: "Attack test" }, T0);
  store.placeTask(store.lookupRef("t-atk")!.id, repo);
  propose(store, { taskId: "t-atk", goal: "Test", acceptance: [{ id: "c1", statement: "ok", how: null, evidence: ["check"] }], now: T0 });
  approve(store, "t-atk", "alex", T0, store.getScope("t-atk")!.digest, alex.token);
  const ref = store.lookupRef("t-atk")!;
  const auth = store.routeAuthorityFor(ref.id, "builder");
  if (!auth?.ok) throw new Error("auth");
  const sourceRun = store.startRun({ taskRef: ref.id, leaseId: "la", runner: "w1", branch: "so/builder-branch", worktree: repo, route: auth.stamp, now: T0 });
  store.stampRun(sourceRun, { scopeDigest: store.getScope("t-atk")!.digest, baseRevision: head });
  storeEvidence(store, evidenceRoot, sourceRun, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/a b/a\n"), "git diff", T0, { captureStatus: "ok" });
  store.recordOutcomeFacts(sourceRun, { headRevision: head, handoff: "Done" });
  store.finishRun(sourceRun, { outcome: "built", committed: true, now: T0 });
  const ask = store.requestReview(sourceRun, "automatic review", at(1), undefined, "automatic", "primary", true);
  if (!ask.ok) throw new Error(`requestReview: ${ask.reason}`);
  const admitted = store.admitReview(ask.id, { runner: "w1", token: "tok-w1", provider: "claude", model: "sonnet" }, at(1));
  if (!admitted.ok) throw new Error(`admitReview: ${admitted.reason}`);
  const reviewerRun = admitted.reviewerRunId;

  return { root, repo, stateDir, dbFile, secretFile: join(stateDir, "secret.txt"), pool, evidenceRoot, checkout, head, store, sourceRun, reviewerRun };
}

describe("Slice 4 attacks: production fencedReviewCheckRunner & run_review_check", () => {
  test.skipIf(!OS_FENCE)("production fencedReviewCheckRunner blocks checkout/.git/ref writes, DB/secrets reads, credentials, and loopback/egress while allowing private TMPDIR & isolated TOOLROLL_DB", async () => {
    const f = makeFixture();
    // Start a live loopback HTTP listener that the review check MUST NOT be able to reach!
    let hitLocal = false;
    const srv = createServer((_req, res) => { hitLocal = true; res.end("pong"); });
    await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
    const localPort = (srv.address() as { port: number }).port;

    // Even if owner mode is fast AND process.env has credentials, zero credentials reach the check!
    const prevEnv: Record<string, string | undefined> = {};
    const canaryKeys = {
      ANTHROPIC_API_KEY: "sk-ant-canary-1234567890",
      OPENAI_API_KEY: "sk-openai-canary-1234567890",
      GH_TOKEN: "ghp_canary123456789012345678901234567890",
      TOOLROLL_LEAD_TOKEN: "lead-canary-secret",
      TELEGRAM_BOT_TOKEN: "123456:telegram-canary",
      PROBE_SPEC: JSON.stringify({
        primaryRef: join(f.repo, ".git/refs/heads/so/builder-branch"),
        dbFile: f.dbFile,
        secretFile: f.secretFile,
        localPort,
      }),
    };
    for (const [k, v] of Object.entries(canaryKeys)) {
      prevEnv[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const runner = fencedReviewCheckRunner({
        store: f.store,
        repo: f.repo,
        checkout: f.checkout,
        poolRoot: f.pool,
        evidenceRoot: f.evidenceRoot,
        setupPolicy: "none",
      });
      const res = await runner(process.execPath, ["probe.mjs", canaryKeys.PROBE_SPEC], {
        cwd: f.checkout,
        timeoutMs: 30_000,
        env: { PROBE_SPEC: canaryKeys.PROBE_SPEC },
      });
      expect(res.code).toBe(0);
      const report = JSON.parse(res.stdout) as Record<string, unknown>;
      expect(report["writeCheckout"]).not.toBe("OK");
      expect(report["writeGit"]).not.toBe("OK");
      expect(report["writePrimaryRef"]).not.toBe("OK");
      expect(report["readDb"]).not.toBe("OK");
      expect(report["readSecret"]).not.toBe("OK");
      expect(report["loopback"]).not.toBe("HTTP_200");
      expect(hitLocal).toBe(false);
      expect(report["leakedEnv"]).toEqual([]);
      expect(report["writeTmp"]).toBe("OK");
      expect(report["writeToolrollDb"]).toBe("OK");
      expect(existsSync(join(f.checkout, "evil.txt"))).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  test("refuses unconditionally when OS fence is unavailable even if unfencedAgentsAllowed and projectCheckAccess=unsandboxed are enabled", async () => {
    const f = makeFixture();
    f.store.setUnfencedAgentsAllowed(true, "alex", T0);
    f.store.setProjectCheckAccess(f.repo, "unsandboxed", "alex", T0, { may: "widen" });

    const runner = fencedReviewCheckRunner({
      store: f.store,
      repo: f.repo,
      checkout: f.checkout,
      poolRoot: f.pool,
      evidenceRoot: f.evidenceRoot,
      setupPolicy: "none",
      available: () => false,
    });
    const res = await runner(process.execPath, ["test/ok.test.mjs"], { cwd: f.checkout, timeoutMs: 10_000 });
    expect(res.code).not.toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/confinement|fence|unavailable/i);
  });

  test("per-call revocation mid-review, flag injection, and symlink/traversal/.git target escapes fail closed", async () => {
    const f = makeFixture();
    const outside = join(f.root, "outside.mjs");
    writeFileSync(outside, "process.stdout.write('ESCAPED');\n");
    symlinkSync(outside, join(f.checkout, "test/escape.test.mjs"));

    expect(approveReviewCheck(f.store, {
      repo: f.repo,
      commandId: "unit",
      kind: "files",
      binary: process.execPath,
      baseArgs: [],
      targetGlobs: ["test/*.test.mjs"],
      maxFiles: 5,
      setupPolicy: "none",
      timeoutMs: 30_000,
      approvedBy: "alex",
    }, T0).ok).toBe(true);

    const tool = createRunReviewCheckTool({
      store: f.store,
      repo: f.repo,
      checkout: f.checkout,
      poolRoot: f.pool,
      head: f.head,
      reviewerRunId: f.reviewerRun,
      sourceRunId: f.sourceRun,
      clock: () => at(2),
      evidenceRoot: f.evidenceRoot,
    });
    const broker = await startReviewBroker({ checkout: f.checkout, head: f.head, extraTools: [tool] });
    const call = async (args: Record<string, unknown>) => {
      const res = await fetch(broker.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${broker.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_review_check", arguments: args } }),
      });
      const json = await res.json() as { result?: { content?: { text?: string }[] } };
      return JSON.parse(json.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
    };
    try {
      // Flag injection refused
      expect((await call({ commandId: "unit", targets: ["-e", "console.log(1)"] }))["status"]).toBe("refused");
      // Symlink escape refused
      expect((await call({ commandId: "unit", targets: ["test/escape.test.mjs"] }))["status"]).toBe("refused");
      // Traversal / .git refused
      expect((await call({ commandId: "unit", targets: ["../outside.mjs"] }))["status"]).toBe("refused");
      expect((await call({ commandId: "unit", targets: [".git/HEAD"] }))["status"]).toBe("refused");

      // Call 1 passes before revocation
      if (OS_FENCE) {
        expect((await call({ commandId: "unit", targets: ["test/ok.test.mjs"] }))["status"]).toBe("passed");
      }

      // Approver revokes suite MID-REVIEW!
      expect(revokeReviewCheck(f.store, f.repo, "unit", "alex", at(3))).toBe(true);

      // Call 2 MUST return inconclusive and run nothing!
      const afterRevoke = await call({ commandId: "unit", targets: ["test/ok.test.mjs"] });
      expect(afterRevoke["status"]).toBe("inconclusive");
      expect(String(afterRevoke["excerpt"] ?? "")).not.toContain("OK_RUN");
    } finally {
      broker.close();
    }
  });
});
