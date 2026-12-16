import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "./cli.js";
import { storeEvidence } from "./evidence.js";
import { grokActorLabel, grokTokenFilePath, writeGrokTokenFile } from "./grok.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { runOperate } from "./operate.js";
import { ROADMAP_QUOTAS } from "./roadmap-types.js";
import { addApprover, approvalOf, approve, propose } from "./scope.js";
import { recordAgentTurn, attemptKeyOf } from "./agent-board.js";
import { captureRunLiveDetail, openStore, recordReleaseStep, type Store } from "./store.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { register } from "./runner.js";
import { assignmentOf } from "./assignment.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const LATER = (ms: number): Date => new Date(NOW.getTime() + ms);

let root: string;
let db: string;
let evidenceRoot: string;
let repoA: string;
let repoB: string;
let alexPassword: string;

function initGitRepo(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(folder, "README.md"), "grok test repo\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed");
  return git("rev-parse", "HEAD");
}

function withStore<T>(fn: (store: Store) => T): T {
  const store = openStore(db);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

async function runCliJson(argv: string[]): Promise<{ code: number; raw: string; data: Record<string, unknown> }> {
  let out = "";
  const code = await main(argv, line => { out += `${line}\n`; }, {
    release: { database: db, stateDir: dirname(db), now: () => NOW },
  });
  const trimmed = out.trim();
  return { code, raw: trimmed, data: trimmed.startsWith("{") ? JSON.parse(trimmed) as Record<string, unknown> : {} };
}

async function runOpJson(command: string, argv: string[], now = NOW): Promise<{ code: number; raw: string; data: Record<string, unknown> }> {
  let out = "";
  const code = await runOperate(command, [...argv, "--db", db, "--json"], line => { out += `${line}\n`; }, { now });
  const trimmed = out.trim();
  return { code, raw: trimmed, data: trimmed.startsWith("{") ? JSON.parse(trimmed) as Record<string, unknown> : {} };
}

async function runOpText(command: string, argv: string[], now = NOW): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await runOperate(command, [...argv, "--db", db], line => { out += `${line}\n`; }, { now });
  return { code, out: out.trim() };
}

function seedFinishedTask(store: Store, taskId: string, repo: string, head: string, title = "Fix checkout total"): { runId: number; digest: string } {
  store.createTask({ id: taskId, title }, NOW);
  const ref = store.refFor("built-in", taskId).id;
  store.placeTask(ref, repo, {}, NOW);
  propose(store, {
    taskId,
    goal: title,
    touches: ["src/total.ts"],
    acceptance: [{ id: "c1", statement: "Totals add up.", how: null, evidence: ["check"] }],
    now: NOW,
  });
  const approved = approve(store, taskId, "alex", NOW, store.getScope(taskId)!.digest, alexPassword);
  if (!approved.ok) throw new Error(`approve fixture failed: ${JSON.stringify(approved)}`);
  const authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw new Error("route fixture failed");
  const runId = store.startRun({
    taskRef: ref,
    leaseId: `lease-${taskId}`,
    runner: "worker-1",
    branch: `toolroll/${taskId}`,
    worktree: join(root, `pool-${taskId}`),
    route: authority.stamp,
    now: LATER(-60 * 60_000),
  });
  store.stampRun(runId, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: "b".repeat(40) });
  store.recordOutcomeFacts(runId, { headRevision: head, handoff: "Totals include tax now." });
  store.handle.prepare("UPDATE run SET auth_mode = 'api-key' WHERE id = ?").run(runId);
  store.recordUsage(runId, { tokensIn: 1200, tokensOut: 400, costUsd: 0.12 });
  store.finishRun(runId, { outcome: "built", committed: true, now: LATER(-30 * 60_000) });
  store.setTaskState(taskId, "done", LATER(-30 * 60_000));
  store.saveProofVerdict(runId, "verified", [], LATER(-30 * 60_000), [
    { id: "c1", statement: "Totals add up.", requiredEvidence: ["check"], state: "pass", detail: [], answered: [], review: null },
  ] as never, "verified");
  storeEvidence(
    store,
    evidenceRoot,
    runId,
    "terminal-diff",
    "diff.patch",
    Buffer.from("diff --git a/src/total.ts b/src/total.ts\n--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1 +1 @@\n-old\n+new\n"),
    "git diff (exit 0)",
    LATER(-30 * 60_000),
    { captureStatus: "ok" },
  );
  storeEvidence(store, evidenceRoot, runId, "check-log", "checks.txt", Buffer.from("1 test passed\n"), "npm test", LATER(-30 * 60_000), { captureStatus: "ok" });
  sealVerificationReceipt(store, evidenceRoot, runId, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, LATER(-30 * 60_000));
  const receipt = assignmentOf(store, taskId, NOW, { principal: "operator", repos: [repo] }, evidenceRoot)?.receipt;
  if (!receipt) throw new Error("missing receipt fixture");
  return { runId, digest: receipt.digest };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-grok-test-")));
  db = join(root, "orders.db");
  evidenceRoot = join(root, "evidence");
  mkdirSync(evidenceRoot, { recursive: true });
  repoA = join(root, "repo-alpha");
  repoB = join(root, "repo-beta");
  initGitRepo(repoA);
  initGitRepo(repoB);
  withStore(store => {
    const alex = addApprover(store, "alex", NOW);
    if (!alex.ok) throw new Error("approver fixture");
    alexPassword = alex.token;
    for (const phase of ["build", "plan", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", NOW);
    }
    register(store, { name: "worker-1", host: "test", capacity: 4, repos: [repoA, repoB], now: NOW, newToken: () => "tok-worker-1" });
    store.setVerifyCommand({ repo: repoA, command: "npm test", timeoutMs: 300_000, approvedBy: "alex" }, NOW);
    store.setVerifyCommand({ repo: repoB, command: "npm test", timeoutMs: 300_000, approvedBy: "alex" }, NOW);
  });
});

afterEach(() => {
  delete process.env["TOOLROLL_AS"];
  delete process.env["CONSOLE_URL"];
  rmSync(root, { recursive: true, force: true });
});

describe("toolroll grok connect / status / disconnect", () => {
  test("requires person proof, writes 0600 secret file, never prints token, and revokes immediately", async () => {
    // Refuses wrong password and missing proof.
    expect((await runOpJson("grok", ["connect", "--as", "alex", "--token", "wrong-password"])).code).toBe(3);
    expect((await runOpJson("grok", ["connect"])).code).toBe(3);

    // Refuses viewer account (only an active approver may connect).
    const viewerToken = withStore(store => {
      const added = addApprover(store, "viewer-bob", NOW, { name: "alex", token: alexPassword });
      if (!added.ok) throw new Error("viewer fixture");
      store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'viewer-bob'").run();
      return added.token;
    });
    expect((await runOpJson("grok", ["connect", "--as", "viewer-bob", "--token", viewerToken])).code).toBe(3);

    // Real connect with approver password.
    const connected = await runOpJson("grok", ["connect", "--as", "alex", "--token", alexPassword]);
    expect(connected.code).toBe(0);
    expect(connected.data).toMatchObject({
      ok: true,
      command: "grok connect",
      connected: true,
      owner: "alex",
      actor: grokActorLabel("alex"),
      fileMode: "0600",
    });

    // Token file exists at <stateDir>/.toolroll-secrets/grok-token with mode 0600 inside 0700 folder.
    const tokenPath = grokTokenFilePath(db)!;
    expect(connected.data["tokenFile"]).toBe(tokenPath);
    const dirMode = lstatSync(dirname(tokenPath)).mode & 0o777;
    const fileMode = lstatSync(tokenPath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);

    const secret = readFileSync(tokenPath, "utf8").trim();
    expect(secret.startsWith("gb_")).toBe(true);
    // Secret must NEVER appear in connect stdout (JSON or plain text).
    expect(connected.raw).not.toContain(secret);
    expect(connected.raw).not.toContain("gb_");

    // Plain-text connect also never leaks the secret and rotates the prior credential.
    const plainConnect = await runOpText("grok", ["connect", "--as", "alex", "--token", alexPassword]);
    expect(plainConnect.code).toBe(0);
    const rotatedSecret = readFileSync(tokenPath, "utf8").trim();
    expect(rotatedSecret).not.toBe(secret);
    expect(plainConnect.out).not.toContain(rotatedSecret);
    expect(plainConnect.out).not.toContain("gb_");
    expect(withStore(store => store.grokFor(secret))).toBeNull();
    expect(withStore(store => store.grokFor(rotatedSecret)?.owner)).toBe("alex");

    // grok status (both unauthenticated and via --as grok) reports connected state and never leaks token.
    const statusViaGrok = await runOpJson("grok", ["status", "--as", "grok"]);
    expect(statusViaGrok.code).toBe(0);
    expect(statusViaGrok.data).toMatchObject({
      ok: true,
      command: "grok status",
      connected: true,
      owner: "alex",
      actor: "Grok Bot via alex",
      filePresent: true,
      fileMode: "0600",
      fileValid: true,
    });
    expect(statusViaGrok.data["lastUsedAt"]).toBe(NOW.toISOString());
    expect(statusViaGrok.raw).not.toContain(rotatedSecret);
    expect(statusViaGrok.raw).not.toContain("gb_");

    // Disconnect requires password; wrong password fails and leaves credential live.
    expect((await runOpJson("grok", ["disconnect", "--as", "alex", "--token", "wrong"])).code).toBe(3);
    expect(withStore(store => store.grokFor(rotatedSecret)?.owner)).toBe("alex");

    // Real disconnect revokes immediately and removes the private file.
    const disconnected = await runOpJson("grok", ["disconnect", "--as", "alex", "--token", alexPassword]);
    expect(disconnected.code).toBe(0);
    expect(disconnected.data).toMatchObject({
      ok: true,
      command: "grok disconnect",
      connected: false,
      owner: "alex",
      actor: "Grok Bot via alex",
      revoked: 1,
      fileRemoved: true,
    });
    expect(withStore(store => store.grokFor(rotatedSecret))).toBeNull();

    // Replaying a saved copy of the revoked token file is refused immediately.
    writeGrokTokenFile(db, rotatedSecret);
    const replayed = await runOpJson("status", ["--as", "grok"]);
    expect(replayed.code).toBe(3);
    expect(replayed.data).toMatchObject({ ok: false, reason: "unauthenticated" });
  });
});

describe("Grok Bot allowed READ, FILE, and STEER/SEND-BACK acts", () => {
  beforeEach(async () => {
    const res = await runOpJson("grok", ["connect", "--as", "alex", "--token", alexPassword]);
    expect(res.code).toBe(0);
    writeFileSync(join(dirname(db), "console-url"), "https://console.example.test\n");
  });

  test("READ commands work via --as grok --json and TOOLROLL_AS=grok, with deep console URLs and brief summaries", async () => {
    const head = execFileSync("git", ["-C", repoA, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const { runId: builtRun } = withStore(store => seedFinishedTask(store, "task-built", repoA, head, "Built checkout fix"));

    // Seed a failed build run in the last 24h and an unapproved task waiting on approval.
    withStore(store => {
      store.createTask({ id: "task-failed", title: "Broken migration check" }, LATER(-2 * 60 * 60_000));
      const failRef = store.refFor("built-in", "task-failed").id;
      store.placeTask(failRef, repoA, {}, LATER(-2 * 60 * 60_000));
      propose(store, { taskId: "task-failed", goal: "Check migration", touches: ["src/m.ts"], acceptance: [], now: LATER(-2 * 60 * 60_000) });
      const ok = approve(store, "task-failed", "alex", LATER(-2 * 60 * 60_000), store.getScope("task-failed")!.digest, alexPassword);
      if (!ok.ok) throw new Error("approve failed task");
      const authority = store.routeAuthorityFor(failRef, "builder");
      if (!authority?.ok) throw new Error("route failed task");
      const failRun = store.startRun({
        taskRef: failRef,
        leaseId: "lease-failed",
        runner: "worker-1",
        branch: "toolroll/task-failed",
        worktree: join(root, "pool-failed"),
        route: authority.stamp,
        now: LATER(-90 * 60_000),
      });
      store.finishRun(failRun, { outcome: "failed", reason: "tests failed on sqlite lock", now: LATER(-80 * 60_000) });
      store.setTaskState("task-failed", "failed", LATER(-80 * 60_000));

      // Unapproved task needing person approval.
      store.createTask({ id: "task-needs-approval", title: "Add rate limiter" }, LATER(-10 * 60_000));
      store.placeTask(store.refFor("built-in", "task-needs-approval").id, repoA, {}, LATER(-10 * 60_000));
      propose(store, { taskId: "task-needs-approval", goal: "Limit requests", touches: ["src/limit.ts"], acceptance: [], now: LATER(-10 * 60_000) });

      // Release step for release status --as grok --json.
      recordReleaseStep(store, {
        taskId: "release-0.9.165",
        tag: "v0.9.165",
        version: "0.9.165",
        pr: 42,
        step: "check",
        state: "running",
        at: LATER(-5 * 60_000),
      });
    });

    // 1. status --as grok --json & TOOLROLL_AS=grok
    const statusFlag = await runOpJson("status", ["--as", "grok"]);
    expect(statusFlag.code).toBe(0);
    expect(statusFlag.data["ok"]).toBe(true);
    process.env["TOOLROLL_AS"] = "grok";
    const statusEnv = await runOpJson("status", []);
    delete process.env["TOOLROLL_AS"];
    expect(statusEnv.code).toBe(0);
    expect(statusEnv.data["ok"]).toBe(true);

    // 2. needs --as grok --json (and plain text: one line per item + deep console URL)
    const needsJson = await runOpJson("needs", ["--as", "grok"]);
    expect(needsJson.code).toBe(0);
    expect(needsJson.data["ok"]).toBe(true);
    expect(needsJson.data["consoleUrl"]).toBe("https://console.example.test");
    const items = needsJson.data["items"] as Array<Record<string, unknown>>;
    expect(items.length).toBeGreaterThanOrEqual(2);
    const approvalNeed = items.find(one => one["id"] === "task-needs-approval");
    expect(approvalNeed).toBeDefined();
    expect(approvalNeed!["group"]).toBe("approve");
    expect(approvalNeed!["href"]).toBe("/t/task-needs-approval");
    expect(approvalNeed!["url"]).toBe("https://console.example.test/t/task-needs-approval");
    expect(String(approvalNeed!["line"])).toContain("https://console.example.test/t/task-needs-approval");
    expect(String(approvalNeed!["line"])).not.toContain("\n");

    const needsText = await runOpText("needs", ["--as", "grok"]);
    expect(needsText.code).toBe(0);
    expect(needsText.out.split("\n").length).toBe(items.length);

    // 3. brief --since 24h --as grok --json (and ISO --since + bad --since exit 2)
    const brief = await runOpJson("brief", ["--since", "24h", "--as", "grok"]);
    expect(brief.code).toBe(0);
    expect(brief.data["ok"]).toBe(true);
    const finished = brief.data["finished"] as Array<Record<string, unknown>>;
    const failed = brief.data["failed"] as Array<Record<string, unknown>>;
    const needsYou = brief.data["needsYou"] as Record<string, unknown>;
    const spend = brief.data["spend"] as Record<string, unknown>;
    expect(finished.map(one => one["taskId"])).toContain("task-built");
    expect(finished.find(one => one["taskId"] === "task-built")?.["url"]).toBe(`https://console.example.test/r/${builtRun}`);
    expect(failed.map(one => one["taskId"])).toContain("task-failed");
    expect(Number(needsYou["count"])).toBeGreaterThanOrEqual(2);
    expect(Number(spend["totalMicrousd"])).toBe(120_000);
    expect(spend["totalUsd"]).toBe("$0.12");

    const briefIso = await runOpJson("brief", ["--since", "2026-12-10T00:00:00.000Z", "--as", "grok"]);
    expect(briefIso.code).toBe(0);
    expect(briefIso.data["since"]).toBe("2026-12-10T00:00:00.000Z");

    const briefBad = await runOpJson("brief", ["--since", "not-a-duration", "--as", "grok"]);
    expect(briefBad.code).toBe(2);
    expect(briefBad.data).toMatchObject({ ok: false, reason: "usage" });

    // 4. task list / task show / task review --brief
    const taskList = await runOpJson("task", ["list", "--as", "grok"]);
    expect(taskList.code).toBe(0);
    expect(taskList.data["ok"]).toBe(true);

    const taskShow = await runOpJson("task", ["show", "task-built", "--as", "grok"]);
    expect(taskShow.code).toBe(0);
    expect(taskShow.data["ok"]).toBe(true);
    expect(taskShow.data["now"]).toMatchObject({ state: "done", reason: { code: "built" }, text: expect.any(String), plan: null, helpers: { active: null } });

    withStore(store => {
      captureRunLiveDetail(store, builtRun, true, NOW);
      recordAgentTurn(store, { run: builtRun, attemptKey: attemptKeyOf(store, builtRun)!, state: "idle", at: NOW });
      store.handle.prepare("UPDATE agent_now SET plan_json=?, step_text=?, step_at=? WHERE run=?")
        .run(JSON.stringify([{ status: "done", text: "echo private-command" }]), "Running echo private-command", NOW.toISOString(), builtRun);
    });
    const hidden = await runOpJson("task", ["show", "task-built", "--as", "grok"]);
    expect(hidden.data["now"]).toMatchObject({ plan: { done: 1 } });
    expect(hidden.raw).not.toContain("private-command");

    const taskReview = await runOpJson("task", ["review", "task-built", "--brief", "--as", "grok"]);
    expect(taskReview.code).toBe(0);
    expect(taskReview.data["ok"]).toBe(true);

    // 5. roadmap schema / roadmap list / roadmap show
    const rmSchema = await runOpJson("roadmap", ["schema", "--as", "grok"]);
    expect(rmSchema.code).toBe(0);
    expect(rmSchema.data["ok"]).toBe(true);

    const rmAdd = await runOpJson("roadmap", ["add", "Read check item", "--repo", repoA, "--as", "grok"]);
    expect(rmAdd.code).toBe(0);
    const rmId = String(rmAdd.data["itemId"]);

    const rmList = await runOpJson("roadmap", ["list", "--as", "grok"]);
    expect(rmList.code).toBe(0);
    expect(JSON.stringify(rmList.data)).toContain(rmId);

    const rmShow = await runOpJson("roadmap", ["show", rmId, "--as", "grok"]);
    expect(rmShow.code).toBe(0);
    expect(rmShow.data["ok"]).toBe(true);

    // 6. spend --as grok --json
    const spendCmd = await runOpJson("spend", ["--as", "grok"]);
    expect(spendCmd.code).toBe(0);
    expect(spendCmd.data["ok"]).toBe(true);

    // 7. release status --as grok --json (via main() so cli.ts top-level gate is also exercised)
    const relStatus = await runCliJson(["release", "status", "--db", db, "--as", "grok", "--json"]);
    expect(relStatus.code).toBe(0);
    expect(relStatus.data["ok"]).toBe(true);
    expect((relStatus.data["release"] as Record<string, unknown>)["version"]).toBe("0.9.165");
  });

  test("FILE commands quarantine new tasks, land roadmap items in Inbox with agent provenance + quota, and record Grok attribution", async () => {
    // Enable an aggressive auto-approve operating mode on repoA — Grok Bot must NEVER trigger auto-approval or auto-plan spend!
    const modeDigest = withStore(store => {
      const terms = { ...presetTerms("hands-off", LATER(24 * 3_600_000).toISOString()), autoApproveFiling: true, planAuto: true };
      const digest = modeDigestOf(terms);
      store.signMode({
        repo: repoA,
        name: terms.name,
        termsJson: modeTermsJson(terms),
        digest,
        signedBy: "alex",
        absoluteExpiry: terms.absoluteExpiry,
        publication: terms.publication,
      }, NOW);
      return digest;
    });

    // 1. task add --as grok --json: queued, unapproved, quarantined from mode auto-approval, no auto-plan, attributed.
    const added = await runOpJson("task", [
      "add", "Fix login timeout",
      "--repo", repoA,
      "--goal", "Prevent login calls from hanging past 10s",
      "--as", "grok",
    ]);
    expect(added.code).toBe(0);
    expect(added.data["ok"]).toBe(true);
    const taskId = String((added.data["task"] as Record<string, unknown>)["id"]);

    withStore(store => {
      const ref = store.lookupRef(taskId);
      expect(store.filedViaOf(taskId)).toBe("grok");
      expect(ref?.plan).toBeNull();
      const scope = store.getScope(taskId);
      expect(scope).not.toBeNull();
      expect(approvalOf(scope!).approved).toBe(false);
      // Operating mode auto-approval MUST refuse to seal a grok-filed scope!
      expect(store.sealScopeApproval(taskId, "alex", NOW, {}, { kind: "mode", modeDigest })).toBe(false);
      expect(approvalOf(store.getScope(taskId)!).approved).toBe(false);
      // Attribution in action_ledger records "Grok Bot via alex".
      const ledger = store.handle.prepare("SELECT actor, action FROM action_ledger WHERE task_id = ?").all(taskId) as Array<{ actor: string; action: string }>;
      expect(ledger.some(row => row.actor === "Grok Bot via alex")).toBe(true);
      // Never marks lead = 1 (Grok Bot is not the lead; person pings still fire).
      const acts = store.taskActs(ref!.id);
      expect(acts.length).toBeGreaterThan(0);
      expect(acts.every(one => !one.lead)).toBe(true);
    });

    // 2. roadmap add --as grok --json: Inbox-only, agent provenance, attributed, hourly quota enforced.
    const nonInbox = await runOpJson("roadmap", ["add", "Skip inbox", "--repo", repoA, "--column", "next_up", "--as", "grok"]);
    expect(nonInbox.code).not.toBe(0);
    expect(nonInbox.data).toMatchObject({ ok: false, reason: "agent-inbox-only" });

    let firstRoadmapId = "";
    for (let i = 0; i < ROADMAP_QUOTAS.leadPerHour; i += 1) {
      const res = await runOpJson("roadmap", ["add", `Grok roadmap idea ${i + 1}`, "--repo", repoA, "--as", "grok"]);
      expect(res.code, `item ${i + 1}`).toBe(0);
      if (i === 0) firstRoadmapId = String(res.data["itemId"]);
    }
    const overQuota = await runOpJson("roadmap", ["add", "Over hourly quota", "--repo", repoA, "--as", "grok"]);
    expect(overQuota.code).not.toBe(0);
    expect(overQuota.data).toMatchObject({ ok: false, reason: "rate-limited" });

    withStore(store => {
      const numericId = Number(firstRoadmapId.replace(/^rm-/, ""));
      const row = store.handle.prepare("SELECT column_id, created_via, content_provenance, actor_person, actor_agent FROM roadmap_item WHERE id = ?").get(numericId) as {
        column_id: string;
        created_via: string;
        content_provenance: string;
        actor_person: string;
        actor_agent: string | null;
      };
      expect(row.column_id).toBe("inbox");
      expect(row.created_via).toBe("lead");
      expect(row.content_provenance).toBe("agent");
      expect(row.actor_person).toBe("alex");
      expect(row.actor_agent).toBe("Grok Bot");
      const ledger = store.handle.prepare("SELECT actor, action FROM action_ledger WHERE action = 'roadmap item created'").all() as Array<{ actor: string; action: string }>;
      expect(ledger.some(one => one.actor === "Grok Bot via alex")).toBe(true);
    });
  });

  test("STEER and SEND BACK record Grok attribution and never auto-approve or auto-plan", async () => {
    const head = execFileSync("git", ["-C", repoA, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    withStore(store => {
      seedFinishedTask(store, "task-reviewable", repoA, head, "Implement retry backoff");
      // Queued task for steering (finished tasks reject steering notes because no next attempt can read them).
      store.createTask({ id: "task-steerable", title: "Retry policy cleanup" }, NOW);
      store.placeTask(store.refFor("built-in", "task-steerable").id, repoA, {}, NOW);
      propose(store, { taskId: "task-steerable", goal: "Clean up retries", touches: ["src/retry.ts"], acceptance: [], now: NOW });
      // Active auto-approve operating mode must NOT auto-approve or auto-plan a Grok send-back.
      const terms = { ...presetTerms("hands-off", LATER(24 * 3_600_000).toISOString()), autoApproveFiling: true, planAuto: true };
      store.signMode({
        repo: repoA,
        name: terms.name,
        termsJson: modeTermsJson(terms),
        digest: modeDigestOf(terms),
        signedBy: "alex",
        absoluteExpiry: terms.absoluteExpiry,
        publication: terms.publication,
      }, NOW);
    });

    // 1. task steer --as grok --json
    const steered = await runOpJson("task", ["steer", "task-steerable", "--note", "Keep existing retry limit at 3", "--as", "grok"]);
    expect(steered.code).toBe(0);
    expect(steered.data["ok"]).toBe(true);
    withStore(store => {
      const ref = store.lookupRef("task-steerable")!;
      const notes = store.listSteerNotes(ref.id);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.author).toBe("Grok Bot via alex");
      expect(notes[0]!.note).toBe("Keep existing retry limit at 3");
      const ledger = store.handle.prepare("SELECT actor, action FROM action_ledger WHERE task_id = 'task-steerable' AND action = 'task steer'").all() as Array<{ actor: string; action: string }>;
      expect(ledger.some(row => row.actor === "Grok Bot via alex")).toBe(true);
    });

    // 2. task send-back (via main() so alias `send-back` -> `revise` is verified end-to-end)
    const sentBack = await runCliJson([
      "task", "send-back", "task-reviewable",
      "--feedback", "Add edge-case test for empty input",
      "--db", db, "--as", "grok", "--json",
    ]);
    expect(sentBack.code).toBe(0);
    expect(sentBack.data["ok"]).toBe(true);
    const result = sentBack.data["result"] as Record<string, unknown>;
    expect(result["approved"]).toBe(false);
    expect(result["planning"]).toBe(false);
    expect(result["actor"]).toBe("Grok Bot via alex");

    const revId = String(result["id"]);
    withStore(store => {
      expect(approvalOf(store.getScope(revId)!).approved).toBe(false);
      expect(store.lookupRef(revId)?.plan).toBeNull();
      const comments = store.handle.prepare("SELECT author, note FROM diff_comment WHERE consumed_by = ?").all(revId) as Array<{ author: string; note: string }>;
      expect(comments).toHaveLength(1);
      expect(comments[0]!.author).toBe("Grok Bot via alex");
      expect(comments[0]!.note).toBe("Add edge-case test for empty input");
      const ledger = store.handle.prepare("SELECT actor, action FROM action_ledger WHERE task_id = ?").all(revId) as Array<{ actor: string; action: string }>;
      expect(ledger.some(row => row.actor === "Grok Bot via alex" && row.action === "task revision requested")).toBe(true);
    });
  });

  test("project-restricted owner scopes every Grok Bot read and file to their allowed repos", async () => {
    const samPassword = withStore(store => {
      const added = addApprover(store, "sam", NOW, { name: "alex", token: alexPassword });
      if (!added.ok) throw new Error("sam fixture");
      // Seed one task in repoA and one secret task in repoB.
      store.createTask({ id: "task-in-a", title: "Visible alpha task" }, NOW);
      store.placeTask(store.refFor("built-in", "task-in-a").id, repoA, {}, NOW);
      propose(store, { taskId: "task-in-a", goal: "Alpha work", touches: ["a.ts"], acceptance: [], now: NOW });

      store.createTask({ id: "task-in-b", title: "Private beta task" }, NOW);
      store.placeTask(store.refFor("built-in", "task-in-b").id, repoB, {}, NOW);
      propose(store, { taskId: "task-in-b", goal: "Beta secret", touches: ["b.ts"], acceptance: [], now: NOW });
      return added.token;
    });

    // Connect Grok Bot as approver `sam`, then restrict `sam` to [repoA] — narrowing access revokes prior Grok credential immediately.
    expect((await runOpJson("grok", ["connect", "--as", "sam", "--token", samPassword])).code).toBe(0);
    withStore(store => {
      const set = store.setAccountProjects("sam", [repoA], "alex", NOW);
      if (!set.ok) throw new Error("sam projects");
    });
    expect((await runOpJson("status", ["--as", "grok"])).code).toBe(3);

    // Mint a Grok Bot credential for restricted `sam`: every read and file stays confined to [repoA].
    const restrictedToken = withStore(store => store.mintGrokCredential("sam", "alex", NOW).token);
    writeGrokTokenFile(db, restrictedToken);

    const needs = await runOpJson("needs", ["--as", "grok"]);
    expect(needs.code).toBe(0);
    expect(needs.raw).toContain("task-in-a");
    expect(needs.raw).not.toContain("task-in-b");

    const needsBeta = await runOpJson("needs", ["--repo", repoB, "--as", "grok"]);
    expect(needsBeta.code).toBe(3);
    expect(needsBeta.data).toMatchObject({ ok: false, reason: "outside-ceiling" });

    const brief = await runOpJson("brief", ["--since", "24h", "--as", "grok"]);
    expect(brief.code).toBe(0);
    expect(brief.raw).not.toContain("task-in-b");

    const briefBeta = await runOpJson("brief", ["--since", "24h", "--repo", repoB, "--as", "grok"]);
    expect(briefBeta.code).toBe(3);

    const taskList = await runOpJson("task", ["list", "--as", "grok"]);
    expect(taskList.code).toBe(0);
    expect(taskList.raw).toContain("task-in-a");
    expect(taskList.raw).not.toContain("task-in-b");

    const showBeta = await runOpJson("task", ["show", "task-in-b", "--as", "grok"]);
    expect(showBeta.code).not.toBe(0);

    const addBeta = await runOpJson("task", ["add", "Sneak into beta", "--repo", repoB, "--as", "grok"]);
    expect(addBeta.code).not.toBe(0);
    expect(withStore(store => store.listTasks().some(t => t.title === "Sneak into beta"))).toBe(false);

    // Loose file permissions fail closed before running any command.
    const tokenPath = grokTokenFilePath(db)!;
    chmodSync(tokenPath, 0o644);
    const openPerms = await runOpJson("status", ["--as", "grok"]);
    expect(openPerms.code).toBe(3);
    expect(openPerms.data).toMatchObject({ ok: false, reason: "unauthenticated" });
  });
});
