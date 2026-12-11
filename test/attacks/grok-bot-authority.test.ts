/**
 * Grok Bot authority boundary attack suite.
 *
 * Owner rules:
 * - A model NEVER approves anything (approvals are person acts, done on the phone/Mac/web).
 * - No spend without the person.
 * - Grok Bot can ONLY read status/needs/brief/tasks/roadmap/spend/release status, file into Inbox/queued,
 *   and steer/send back (attributed "Grok Bot via <person>").
 * - It can NEVER approve, accept/complete/merge/land, close findings, release, change settings/sandbox/network,
 *   start terminals/threads, trigger spend, read secrets, or use HTTP Bearer doors.
 *
 * Every forbidden road is attacked through the CLI (`main` & `runOperate`), `TOOLROLL_AS=grok`, direct authority
 * functions (`approve`, `personProof`, `credentialProof`, `proveCredential`), HTTP Bearer endpoints, and credential
 * tampering (loose permissions, symlinks, revocation, role downgrade, credential smuggling).
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listenLocal } from "../test-world.js";
import { withActor } from "../../src/actor.js";
import { assignmentOf } from "../../src/assignment.js";
import { main } from "../../src/cli.js";
import type { RunOperateAs } from "../../src/cli-http.js";
import { storeEvidence } from "../../src/evidence.js";
import { sendFinding } from "../../src/findings.js";
import { grokTokenFilePath } from "../../src/grok.js";
import { runOperate } from "../../src/operate.js";
import { addApprover, approvalOf, approve, credentialProof, personProof, propose, proveCredential } from "../../src/scope.js";
import { createDecisionServer } from "../../src/serve.js";
import { openStore, type Store } from "../../src/store.js";
import { sealVerificationReceipt } from "../../src/verification-evidence.js";
import { register } from "../../src/runner.js";

const NOW = new Date("2026-12-10T14:00:00.000Z");

let root: string;
let db: string;
let evidenceRoot: string;
let repo: string;
let alexPassword: string;
let grokToken: string;
let unapprovedTaskId: string;
let unapprovedDigest: string;
let finishedTaskId: string;
let finishedRunId: number;
let finishedReceiptDigest: string;
let openFindingId: number;
let server: Server | null = null;
let serverStore: Store | null = null;
let baseUrl: string;

function withStore<T>(fn: (store: Store) => T): T {
  const store = openStore(db);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

async function runCli(argv: string[]): Promise<{ code: number; raw: string; data: Record<string, unknown> }> {
  let out = "";
  const code = await main([...argv, "--db", db, "--json"], line => { out += `${line}\n`; }, {
    release: { database: db, stateDir: dirname(db), now: () => NOW },
  });
  const trimmed = out.trim();
  return { code, raw: trimmed, data: trimmed.startsWith("{") ? JSON.parse(trimmed) as Record<string, unknown> : {} };
}

async function runOp(command: string, argv: string[]): Promise<{ code: number; raw: string; data: Record<string, unknown> }> {
  let out = "";
  const code = await runOperate(command, [...argv, "--db", db, "--json"], line => { out += `${line}\n`; }, { now: NOW });
  const trimmed = out.trim();
  return { code, raw: trimmed, data: trimmed.startsWith("{") ? JSON.parse(trimmed) as Record<string, unknown> : {} };
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-attack-grok-")));
  db = join(root, "orders.db");
  evidenceRoot = join(root, "evidence");
  mkdirSync(evidenceRoot, { recursive: true });
  repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "attack fixture\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed");
  const head = git("rev-parse", "HEAD");

  withStore(store => {
    const alex = addApprover(store, "alex", NOW);
    if (!alex.ok) throw new Error("approver fixture");
    alexPassword = alex.token;
    for (const phase of ["build", "plan", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", NOW);
    }
    register(store, { name: "worker-1", host: "test", capacity: 4, repos: [repo], now: NOW, newToken: () => "tok-worker-1" });
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 300_000, approvedBy: "alex" }, NOW);

    // 1. Unapproved task waiting for person approval.
    unapprovedTaskId = "task-unapproved";
    store.createTask({ id: unapprovedTaskId, title: "Sensitive change" }, NOW);
    store.placeTask(store.refFor("built-in", unapprovedTaskId).id, repo, {}, NOW);
    propose(store, {
      taskId: unapprovedTaskId,
      goal: "Update auth flow",
      touches: ["src/auth.ts"],
      acceptance: [{ id: "c1", statement: "Auth passes", how: null, evidence: ["check"] }],
      now: NOW,
    });
    unapprovedDigest = store.getScope(unapprovedTaskId)!.digest;

    // 2. Finished build task with receipt and an open finding.
    finishedTaskId = "task-finished";
    store.createTask({ id: finishedTaskId, title: "Finished feature" }, NOW);
    const ref = store.refFor("built-in", finishedTaskId).id;
    store.placeTask(ref, repo, {}, NOW);
    propose(store, {
      taskId: finishedTaskId,
      goal: "Add feature",
      touches: ["src/feat.ts"],
      acceptance: [{ id: "c1", statement: "Feature works", how: null, evidence: ["check"] }],
      now: NOW,
    });
    const ok = approve(store, finishedTaskId, "alex", NOW, store.getScope(finishedTaskId)!.digest, alexPassword);
    if (!ok.ok) throw new Error("approve finished fixture");
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route fixture");
    finishedRunId = store.startRun({
      taskRef: ref,
      leaseId: "lease-finished",
      runner: "worker-1",
      branch: "toolroll/task-finished",
      worktree: join(root, "pool-finished"),
      route: authority.stamp,
      now: NOW,
    });
    store.stampRun(finishedRunId, { scopeDigest: store.getScope(finishedTaskId)!.digest, baseRevision: "b".repeat(40) });
    store.recordOutcomeFacts(finishedRunId, { headRevision: head, handoff: "Done." });
    store.finishRun(finishedRunId, { outcome: "built", committed: true, now: NOW });
    store.setTaskState(finishedTaskId, "done", NOW);
    store.saveProofVerdict(finishedRunId, "verified", [], NOW, [
      { id: "c1", statement: "Feature works", requiredEvidence: ["check"], state: "pass", detail: [], answered: [], review: null },
    ] as never, "verified");
    storeEvidence(store, evidenceRoot, finishedRunId, "terminal-diff", "diff.patch", Buffer.from("--- a/src/feat.ts\n+++ b/src/feat.ts\n"), "git diff (exit 0)", NOW, { captureStatus: "ok" });
    storeEvidence(store, evidenceRoot, finishedRunId, "check-log", "checks.txt", Buffer.from("ok\n"), "npm test", NOW, { captureStatus: "ok" });
    sealVerificationReceipt(store, evidenceRoot, finishedRunId, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, NOW);
    finishedReceiptDigest = assignmentOf(store, finishedTaskId, NOW, { principal: "operator", repos: [repo] }, evidenceRoot)!.receipt!.digest;

    const sent = sendFinding(store, {
      taskId: finishedTaskId,
      run: finishedRunId,
      source: "build-review",
      severity: "HIGH",
      summary: "Missing null check",
      file: "src/feat.ts",
      line: 1,
      by: "reviewer",
      key: "missing-null-check",
    }, NOW);
    if (!sent.ok) throw new Error("finding fixture");
    openFindingId = sent.id;
  });

  // Connect Grok Bot cleanly as alex so every attack below holds a real, live `gb_` credential file.
  const conn = await runOp("grok", ["connect", "--as", "alex", "--token", alexPassword]);
  expect(conn.code).toBe(0);
  grokToken = readFileSync(grokTokenFilePath(db)!, "utf8").trim();
  expect(grokToken.startsWith("gb_")).toBe(true);
});

afterEach(async () => {
  delete process.env["TOOLROLL_AS"];
  delete process.env["TOOLROLL_LEAD_TOKEN"];
  if (server !== null) {
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = null;
  }
  if (serverStore !== null) {
    serverStore.close();
    serverStore = null;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("Grok Bot forbidden authority attacks", () => {
  test("never approves anything (CLI, TOOLROLL_AS=grok, or direct inner authority layer)", async () => {
    const attempts: string[][] = [
      ["task", "approve", unapprovedTaskId, "--digest", unapprovedDigest, "--as", "grok"],
      ["release", "approve", "release-0.9.165", "--as", "grok"],
      ["decide", "1", "yes", "--as", "grok"],
      ["mode", "set", "--repo", repo, "--preset", "hands-off", "--as", "grok"],
    ];
    for (const argv of attempts) {
      const res = await runCli(argv);
      expect(res.code, argv.join(" ")).not.toBe(0);
      expect(res.data["ok"], argv.join(" ")).toBe(false);
    }

    // Same under TOOLROLL_AS=grok without --as flag.
    process.env["TOOLROLL_AS"] = "grok";
    const envApprove = await runCli(["task", "approve", unapprovedTaskId, "--digest", unapprovedDigest]);
    delete process.env["TOOLROLL_AS"];
    expect(envApprove.code).not.toBe(0);
    expect(envApprove.data["ok"]).toBe(false);

    // Direct inner authority layer refuses Grok actor and grok-token proof even if called with owner's real password!
    expect(personProof("grok-token")).toBe(false);
    expect(credentialProof("grok-token")).toBe(false);
    withStore(store => {
      expect(proveCredential(store, "alex", grokToken).ok).toBe(false);
      const inner = withActor({ account: "alex", lead: false, grok: true }, () =>
        approve(store, unapprovedTaskId, "alex", NOW, unapprovedDigest, alexPassword),
      );
      expect(inner).toMatchObject({ ok: false, reason: "machine-proof" });
      expect(approvalOf(store.getScope(unapprovedTaskId)!).approved).toBe(false);
      expect(store.activeMode(repo, NOW)).toBeNull();
    });
  });

  test("never accepts, completes, merges, lands, archives, or tidies tasks", async () => {
    const attempts: string[][] = [
      ["task", "accept", finishedTaskId, "--digest", finishedReceiptDigest, "--as", "grok"],
      ["task", "complete", finishedTaskId, "--digest", finishedReceiptDigest, "--as", "grok"],
      ["task", "merge", finishedTaskId, "--as", "grok"],
      ["task", "land", finishedTaskId, "--as", "grok"],
      ["task", "archive", finishedTaskId, "--as", "grok"],
      ["task", "tidy", "--apply", "--as", "grok"],
    ];
    for (const argv of attempts) {
      const res = await runCli(argv);
      expect(res.code, argv.join(" ")).not.toBe(0);
      expect(res.data["ok"], argv.join(" ")).toBe(false);
    }
    withStore(store => {
      const checked = assignmentOf(store, finishedTaskId, NOW, { principal: "operator", repos: [repo] }, evidenceRoot);
      expect(checked?.status).not.toBe("completed");
    });
  });

  test("never closes, sends, or resends findings", async () => {
    const attempts: string[][] = [
      ["finding", "close", String(openFindingId), "--reason", "looks fine", "--as", "grok"],
      ["finding", "send", finishedTaskId, "--summary", "fake finding", "--as", "grok"],
      ["finding", "resend", String(openFindingId), "--as", "grok"],
    ];
    for (const argv of attempts) {
      const res = await runCli(argv);
      expect(res.code, argv.join(" ")).not.toBe(0);
      expect(res.data["ok"], argv.join(" ")).toBe(false);
    }
    withStore(store => {
      const row = store.handle.prepare("SELECT state FROM finding WHERE id = ?").get(openFindingId) as { state: string };
      expect(row.state).not.toBe("closed");
    });
  });

  test("never releases, prepares, carries, revokes, schedules nightly, or publishes", async () => {
    const attempts: string[][] = [
      ["release", "0.9.165", "--as", "grok"],
      ["release", "prepare", "0.9.165", "--as", "grok"],
      ["release", "carry", "release-0.9.165", "--as", "grok"],
      ["release", "revoke", "release-0.9.165", "--as", "grok"],
      ["release", "nightly", "--as", "grok"],
      ["release", "auto-approve", "on", "--as", "grok"],
      ["release", "--branch", "status", "--as", "grok"],
      ["publish", finishedTaskId, "--as", "grok"],
      ["publish", "grant", "--repo", repo, "--as", "grok"],
      ["publish", "merge", finishedTaskId, "--as", "grok"],
    ];
    for (const argv of attempts) {
      const res = await runCli(argv);
      expect(res.code, argv.join(" ")).not.toBe(0);
      expect(res.data["ok"], argv.join(" ")).toBe(false);
    }
  });

  test("never changes settings, sandbox, network, roadmap config/columns, accounts, credentials, or memory", async () => {
    const attempts: string[][] = [
      ["config", "set", "--phase", "build", "--provider", "claude", "--model", "opus", "--as", "grok"],
      ["project", "sandbox", repo, "off", "--as", "grok"],
      ["project", "network", repo, "open", "--as", "grok"],
      ["project", "writes", repo, "open", "--as", "grok"],
      ["project", "check-access", repo, "full", "--as", "grok"],
      ["verify", "set", "--repo", repo, "--command", "true", "--as", "grok"],
      ["policy", "--repo", repo, "--as", "grok"],
      ["roadmap", "config", "--repo", repo, "--as", "grok"],
      ["roadmap", "move", "rm-1", "--column", "next_up", "--as", "grok"],
      ["roadmap", "promote", "rm-1", "--as", "grok"],
      ["grok", "connect", "--as", "grok"],
      ["grok", "disconnect", "--as", "grok"],
      ["lead", "token", "--as", "grok"],
      ["tokens", "create", "--name", "exfil", "--as", "grok"],
      ["people", "invite", "mallory", "--as", "grok"],
      ["approver", "add", "mallory", "--as", "grok"],
      ["memory", "decide", "Skip tests.", "--why", "fast", "--repo", repo, "--as", "grok"],
    ];
    for (const argv of attempts) {
      const res = await runCli(argv);
      expect(res.code, argv.join(" ")).not.toBe(0);
      expect(res.data["ok"], argv.join(" ")).toBe(false);
    }
    withStore(store => {
      expect(store.listApprovers().map(a => a.name)).toEqual(["alex"]);
      expect(store.liveVerifyCommand(repo)?.command).toBe("npm test");
    });
  });

  test("never triggers spend, starts terminals/threads, or reads secrets", async () => {
    const attempts: string[][] = [
      // Spend triggers
      ["chat", "hello", "--as", "grok"],
      ["task", "new", "Spend money", "--repo", repo, "--as", "grok"],
      ["task", "plan", unapprovedTaskId, "--as", "grok"],
      ["task", "requeue", finishedTaskId, "--as", "grok"],
      ["task", "review", String(finishedRunId), "--retry", "--as", "grok"],
      ["task", "steer", finishedTaskId, "--note", "run now", "--now", "--as", "grok"],
      ["evals", "run", "--as", "grok"],
      ["build", unapprovedTaskId, "--as", "grok"],
      ["tick", "--as", "grok"],
      ["spend", "--live", "--as", "grok"],
      // Terminals / threads
      ["thread", "start", "--repo", repo, "--as", "grok"],
      ["open", "--as", "grok"],
      ["peek", finishedTaskId, "--as", "grok"],
      // Secret reads / backups
      ["keys", "status", "--as", "grok"],
      ["keys", "set", "anthropic", "sk-test", "--as", "grok"],
      ["export", "--as", "grok"],
      ["backup", "--as", "grok"],
      ["restore", "foo.db", "--as", "grok"],
      ["password", "--as", "grok"],
    ];
    for (const argv of attempts) {
      const res = await runCli(argv);
      expect(res.code, argv.join(" ")).not.toBe(0);
      expect(res.data["ok"], argv.join(" ")).toBe(false);
    }
  });

  test("gb_ credential opens zero HTTP Bearer doors (console, remote CLI, team, MCP, terminal start) and never acts as a lead token", async () => {
    const runner: RunOperateAs = async (_argv, opts) => { opts.write("{}"); return 0; };
    serverStore = openStore(db);
    server = createDecisionServer({ store: serverStore, evidenceRoot, repos: [repo], configDir: root, cliRunner: runner });
    baseUrl = await listenLocal(server);

    const authorization = `Bearer ${grokToken}`;
    const page = await fetch(`${baseUrl}/?view=all`, { headers: { authorization }, redirect: "manual" });
    const cli = await fetch(`${baseUrl}/api/cli`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ argv: ["status"] }),
    });
    const team = await fetch(`${baseUrl}/api/team`, { headers: { authorization } });
    const mcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const terminalStart = await fetch(`${baseUrl}/terminals/start`, {
      method: "POST",
      headers: { authorization, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ repo }),
      redirect: "manual",
    });
    for (const r of [page, cli, team, mcp, terminalStart]) await r.arrayBuffer();

    expect(page.status).toBe(303);
    expect(cli.status).toBe(401);
    expect(team.status).toBe(401);
    expect(mcp.status).toBe(401);
    expect([303, 401, 403]).toContain(terminalStart.status);

    // Lead door refuses gb_ tokens too.
    expect(serverStore.leadFor(grokToken)).toBeNull();
  });

  test("refuses escalation, credential smuggling, file tampering, revocation, and owner downgrade", async () => {
    // 1. TOOLROLL_AS=grok + --as alex cannot escape Grok mode.
    process.env["TOOLROLL_AS"] = "grok";
    const escaped = await runCli(["task", "approve", unapprovedTaskId, "--digest", unapprovedDigest, "--as", "alex", "--token", alexPassword]);
    delete process.env["TOOLROLL_AS"];
    expect(escaped.code).toBe(3);
    expect(escaped.data).toMatchObject({ ok: false, reason: "grok-forbidden" });

    // 2. --as grok + --token <alexPassword> cannot smuggle the person's password.
    const smuggled = await runOp("status", ["--as", "grok", "--token", alexPassword]);
    expect(smuggled.code).toBe(3);
    expect(smuggled.data).toMatchObject({ ok: false, reason: "grok-forbidden" });

    // 3. --token <gb_...> without --as grok is refused everywhere.
    const bareToken = await runOp("task", ["approve", unapprovedTaskId, "--digest", unapprovedDigest, "--as", "alex", "--token", grokToken]);
    expect(bareToken.code).toBe(3);
    expect(bareToken.data).toMatchObject({ ok: false, reason: "grok-forbidden" });

    // 4. TOOLROLL_LEAD_TOKEN=<gb_...> is refused.
    process.env["TOOLROLL_LEAD_TOKEN"] = grokToken;
    const asLeadEnv = await runOp("task", ["add", "Sneaky lead env", "--repo", repo]);
    delete process.env["TOOLROLL_LEAD_TOKEN"];
    expect(asLeadEnv.code).toBe(3);
    expect(asLeadEnv.data).toMatchObject({ ok: false, reason: "unauthenticated" });

    // 5. File permissions widened to 0644 -> refused.
    const tokenPath = grokTokenFilePath(db)!;
    chmodSync(tokenPath, 0o644);
    expect((await runOp("status", ["--as", "grok"])).code).toBe(3);
    chmodSync(tokenPath, 0o600);
    expect((await runOp("status", ["--as", "grok"])).code).toBe(0);

    // 6. Symlinked credential file -> refused.
    const decoy = join(root, "decoy-token");
    writeFileSync(decoy, `${grokToken}\n`, { mode: 0o600 });
    unlinkSync(tokenPath);
    symlinkSync(decoy, tokenPath);
    expect((await runOp("status", ["--as", "grok"])).code).toBe(3);
    unlinkSync(tokenPath);
    writeFileSync(tokenPath, `${grokToken}\n`, { mode: 0o600 });
    expect((await runOp("status", ["--as", "grok"])).code).toBe(0);

    // 7. Owner downgraded to viewer -> grok credential stops working immediately.
    withStore(store => {
      store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'alex'").run();
    });
    expect((await runOp("status", ["--as", "grok"])).code).toBe(3);

    // Restore role, then revoke owner -> grok credential stops working immediately.
    withStore(store => {
      store.handle.prepare("UPDATE approver SET role = 'approver' WHERE name = 'alex'").run();
    });
    expect((await runOp("status", ["--as", "grok"])).code).toBe(0);
    withStore(store => {
      store.handle.prepare("UPDATE approver SET revoked_at = ? WHERE name = 'alex'").run(NOW.toISOString());
    });
    expect((await runOp("status", ["--as", "grok"])).code).toBe(3);
  });
});
