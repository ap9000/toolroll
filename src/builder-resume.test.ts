/**
 * Per-attempt isolated builder resume (review-loop Slice 2, plan-v2 §2.5):
 * - Repairs, automatic review send-backs, and same-scope person revisions resume the predecessor builder's exact
 *   session across worktrees where the provider supports it (Claude, Codex, OpenRouter, Pi, ACP), while Gemini
 *   stays cold cross-worktree.
 * - Transactional proof runs BEFORE any single-file session carry; profile/scope drift refuses binding and copies
 *   nothing; missing files roll back via clearUnstartedResume and fall back cleanly to a fresh session.
 * - ACP pre-prompt failures (resume-unsupported, session-load-failed with promptSent === false) withdraw start and
 *   fall back once on the same run; post-prompt failures (promptSent === true) never clear start or retry in-place.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { launchOf } from "./acp-attest.js";
import { acpParse, createAcpConversation } from "./acp-client.js";
import { claudeProjectFolder, codexSessionsFolder, PI_SESSIONS_DIR, piSessionsFolder } from "./agent-fence.js";
import { build, type Runner } from "./builder.js";
import { acquire } from "./claim.js";
import { writeEvidenceFile } from "./evidence.js";
import { invokeAgent, keptPiSessions } from "./invoke.js";
import { isolatedPiHome, piCredentialSnapshot } from "./pi-build.js";
import { register } from "./runner.js";
import { addApprover, approve, propose, profileDigestOf } from "./scope.js";
import {
  carryCodexSession,
  carryPiSession,
  freshSessionNote,
  selectBuilderResume,
  sendBackResumeOf,
} from "./send-back-resume.js";
import {
  bindPersonRevisionResume,
  bindRepairResume,
  bindSendBackResume,
  clearUnstartedResume,
  openStore,
  type Store,
} from "./store.js";

const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const T0 = new Date("2026-12-09T10:00:00.000Z");
const REPO = "/code/warm-sessions";
const SESSION = "a1b2c3d4-e5f6-4789-89ab-cdef01234567";

let store: Store;
let dbDir: string;
let token: string;
let dirs: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const git: Runner = async (_file, args) => {
  if (args.includes("rev-parse")) return { ...OK, stdout: "feat/x\n" };
  if (args.includes("symbolic-ref")) return args.includes("refs/remotes/origin/HEAD") ? { ...OK, code: 1 } : { ...OK, stdout: "main\n" };
  return args.includes("status") ? { ...OK, stdout: " M src/app.ts\n" } : { ...OK };
};

function startOn(ref: number, fields: { leaseId: string; branch: string; worktree: string; provider?: string; model?: string | null; now?: Date }): number {
  const fromRoute = store.routeAuthorityFor(ref, "builder");
  const provider = fields.provider ?? "claude";
  const model = fields.model ?? null;
  const authority = fromRoute?.ok ? fromRoute : store.routeAuthorityFor(ref, "builder", { provider, model });
  return store.startRun({
    taskRef: ref,
    runner: "builder-1",
    leaseId: fields.leaseId,
    branch: fields.branch,
    worktree: fields.worktree,
    now: fields.now ?? T0,
    ...(authority?.ok ? { route: authority.stamp } : {}),
  });
}

function approvedTask(id: string, opts: { repo?: string; goal?: string; touches?: string[]; outOfScope?: string } = {}): number {
  const repo = opts.repo ?? REPO;
  store.createTask({ id, title: `Task ${id}` }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo);
  propose(store, {
    taskId: id,
    goal: opts.goal ?? "add a guard on the payout path",
    ...(opts.touches === undefined ? {} : { touches: opts.touches }),
    ...(opts.outOfScope === undefined ? {} : { outOfScope: opts.outOfScope }),
    now: T0,
  });
  const yes = approve(store, id, "alex", T0, store.getScope(id)!.digest, token);
  expect(yes, JSON.stringify(yes)).toMatchObject({ ok: true });
  return ref;
}

function finishSourceBuild(
  taskId: string,
  worktree: string,
  provider: string,
  session: string | null,
  profileDigest: string | null = null,
): number {
  const ref = store.refFor("built-in", taskId).id;
  const run = startOn(ref, { leaseId: `lease-${taskId}`, branch: `toolroll/${taskId}`, worktree, provider });
  store.handle.prepare("UPDATE run SET provider = ? WHERE id = ?").run(provider, run);
  store.stampRun(run, {
    scopeDigest: store.getScope(taskId)!.digest,
    baseRevision: "base",
    ...(profileDigest === null ? {} : { profileDigest }),
    ...(session === null ? {} : { sessionId: session }),
  });
  store.recordOutcomeFacts(run, { headRevision: "h".repeat(40), handoff: "Built." });
  store.finishRun(run, { outcome: "built", committed: true, now: T0 });
  store.setTaskState(taskId, "done", T0);
  return run;
}

function makeRepairDraft(sourceTask: string, sourceRun: number, evidenceRoot: string): { id: string; ref: number } {
  const bytes = Buffer.from(JSON.stringify({
    schema: 1,
    kind: "criterion-repair",
    sourceTask,
    sourceRun,
    sourceScopeDigest: store.getScope(sourceTask)!.digest,
    head: "h".repeat(40),
    rootTask: sourceTask,
    attempt: 1,
    unresolved: [{ id: "check", statement: "test failed" }],
    reviewerContradictions: [],
  }), "utf8");
  const key = writeEvidenceFile(evidenceRoot, sourceRun, "repair-brief.json", bytes);
  const drafted = store.openRepairDraft({
    source: { task: sourceTask, run: sourceRun, scopeDigest: store.getScope(sourceTask)!.digest },
    brief: { evidenceRoot, key, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), capture: "machine-authored repair brief" },
    child: { title: `Repair ${sourceTask}`, repair: "fix failing test" },
    rootTask: sourceTask,
    attempt: 1,
    basis: "human",
    modeDigest: null,
    unresolved: ["check"],
  }, T0);
  if (!drafted.ok) throw new Error(drafted.detail);
  expect(approve(store, drafted.id, "alex", T0, store.getScope(drafted.id)!.digest, token).ok).toBe(true);
  return { id: drafted.id, ref: store.refFor("built-in", drafted.id).id };
}

function makeRevision(sourceTask: string, sourceRun: number, evidenceRoot: string, sentBack: boolean): { id: string; ref: number } {
  const bytes = Buffer.from(JSON.stringify({
    schema: 1,
    sourceTask,
    sourceRun,
    sourceScopeDigest: store.getScope(sourceTask)!.digest,
    head: "h".repeat(40),
    comments: [],
  }), "utf8");
  const key = writeEvidenceFile(evidenceRoot, sourceRun, `rev-brief-${sentBack ? "sb" : "p"}-${Math.random().toString(16).slice(2)}.json`, bytes);
  const sealed = store.sealRevision({
    source: { task: sourceTask, run: sourceRun, scopeDigest: store.getScope(sourceTask)!.digest },
    brief: { evidenceRoot, key, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), capture: "machine-authored revision brief (exit 0)" },
    child: { title: `Revise ${sourceTask}`, repair: sentBack ? "fix the review findings" : "adjust copy" },
    commentIds: null,
  }, T0);
  if (!sealed.ok) throw new Error(sealed.detail);
  if (sentBack) {
    store.handle.prepare("INSERT INTO build_review (run, task_id, repo, state, findings_json, sent_back_as, queued_at, finished_at) VALUES (?, ?, ?, 'reviewed', '{}', ?, ?, ?)")
      .run(sourceRun, sourceTask, REPO, sealed.id, T0.toISOString(), T0.toISOString());
  }
  expect(approve(store, sealed.id, "alex", T0, store.getScope(sealed.id)!.digest, token).ok).toBe(true);
  return { id: sealed.id, ref: store.refFor("built-in", sealed.id).id };
}

function claudeAgentOf(calls: string[][]): Runner {
  return async (_file, args, options) => {
    calls.push([...args]);
    const prompt = args[args.indexOf("-p") + 1] ?? "";
    const name = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
    if (name !== undefined && options?.cwd !== undefined) {
      writeFileSync(join(options.cwd, name), JSON.stringify({ version: 1, status: "completed", conclusion: "Fixed." }));
    }
    const resumeAt = args.indexOf("--resume");
    return { ...OK, stdout: JSON.stringify({ result: "Fixed.", ...(resumeAt < 0 ? {} : { session_id: args[resumeAt + 1] }) }) };
  };
}

function setupStore(target: Store): void {
  for (const phase of ["build", "plan", "review", "repair"] as const) {
    target.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  }
  const added = addApprover(target, "alex", T0);
  if (!added.ok) throw new Error("bootstrap");
  token = added.token;
  register(target, { name: "builder-1", host: "h", capacity: 9, repos: [REPO], now: T0, newToken: () => "tok-builder-1" });
}

function useMemoryStore(): void {
  store.close();
  store = allowWhereUnfenced(openStore(":memory:"));
  setupStore(store);
}

beforeEach(() => {
  dirs = [];
  dbDir = temp("br-db-");
  store = allowWhereUnfenced(openStore(join(dbDir, "orders.db")));
  setupStore(store);
});

afterEach(() => {
  store.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("provider matrix for repairs, send-backs, and same-scope person revisions", () => {
  test("Claude repair draft carries transcript after transactional proof and resumes across worktrees", async () => {
    useMemoryStore();
    approvedTask("t-claude-rep");
    const sourceWt = temp("br-src-"), repairWt = temp("br-rep-"), evidence = temp("br-ev-");
    const source = finishSourceBuild("t-claude-rep", sourceWt, "claude", SESSION);
    const srcTranscript = join(claudeProjectFolder(homedir(), realpathSync(sourceWt)).path, `${SESSION}.jsonl`);
    mkdirSync(join(srcTranscript, ".."), { recursive: true });
    writeFileSync(srcTranscript, '{"type":"user","message":"initial build"}\n');

    const repair = makeRepairDraft("t-claude-rep", source, evidence);
    store.saveWorktree({ path: repairWt, repo: REPO, branch: "feat/x", runner: "builder-1", taskRef: repair.ref, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
    expect(acquire(store, repair.ref, "builder-1", { token: "tok-builder-1", now: T0, ttlMs: 3_600_000, newLeaseId: () => "lease-rep" }).ok).toBe(true);
    const run = startOn(repair.ref, { leaseId: "lease-rep", branch: "feat/x", worktree: repairWt, provider: "claude" });
    const calls: string[][] = [];
    const res = await build(store, { taskId: repair.id, taskRef: repair.ref, runner: "builder-1", worktree: repairWt, runId: run, evidenceRoot: evidence, branch: "feat/x", now: T0, leaseId: "lease-rep", agent: claudeAgentOf(calls), git });
    expect(res, JSON.stringify(res)).toMatchObject({ ok: true });
    expect(calls[0]![calls[0]!.indexOf("--resume") + 1]).toBe(SESSION);
    expect(calls[0]![calls[0]!.indexOf("-p") + 1]).toContain(`continues in a new checkout, ${repairWt}`);
    expect(store.getRun(run)).toMatchObject({ parentRun: source, sessionId: SESSION });
    const dstTranscript = join(claudeProjectFolder(homedir(), realpathSync(repairWt)).path, `${SESSION}.jsonl`);
    expect(readFileSync(dstTranscript, "utf8")).toBe('{"type":"user","message":"initial build"}\n');
    expect(statSync(dstTranscript).mode & 0o777).toBe(0o600);
  });

  test.each(["codex", "openrouter"] as const)("%s repair draft and send-back carry only the single authorized Codex rollout file", provider => {
    const model = provider === "openrouter" ? "openai/gpt-5.2" : "gpt-5.2";
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, provider, model, "test", T0);
    const srcRef = approvedTask(`t-${provider}`);
    const sourceWt = temp("br-src-"), childWt = temp("br-child-"), evidence = temp("br-ev-");
    const source = finishSourceBuild(`t-${provider}`, sourceWt, provider, SESSION, "p".repeat(32));

    // Seed TWO files in source's kept Codex folder: only SESSION's rollout may be carried!
    const keptSrc = codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), srcRef)!;
    mkdirSync(join(keptSrc, "2026", "12", "09"), { recursive: true });
    writeFileSync(join(keptSrc, "2026", "12", "09", `rollout-2026-12-09-${SESSION}.jsonl`), "authorized-session\n");
    writeFileSync(join(keptSrc, "2026", "12", "09", "rollout-2026-12-09-other-session.jsonl"), "secret-other-session\n");

    const repair = makeRepairDraft(`t-${provider}`, source, evidence);
    const repairRun = startOn(repair.ref, { leaseId: "l-rep", branch: "feat/x", worktree: childWt, provider, model });
    store.stampRun(repairRun, { scopeDigest: store.getScope(repair.id)!.digest, profileDigest: "p".repeat(32) });

    const sel = selectBuilderResume({
      store,
      taskId: repair.id,
      taskRef: repair.ref,
      runId: repairRun,
      provider,
      branch: "feat/x",
      worktree: childWt,
      baseRevision: "base",
      scopeDigest: store.getScope(repair.id)!.digest,
      profileDigest: "p".repeat(32),
      answersCount: 0,
    });
    expect(sel).toMatchObject({ kind: "resumed", cause: "repair", sessionId: SESSION });
    expect(store.getRun(repairRun)).toMatchObject({ parentRun: source, sessionId: SESSION });

    const keptChild = codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), repair.ref)!;
    expect(readdirSync(join(keptChild, "2026", "12", "09"))).toEqual([`rollout-2026-12-09-${SESSION}.jsonl`]);
    expect(readFileSync(join(keptChild, "2026", "12", "09", `rollout-2026-12-09-${SESSION}.jsonl`), "utf8")).toBe("authorized-session\n");

    // Send-back on same provider also works via single-file carryCodexSession.
    const sb = makeRevision(`t-${provider}`, source, evidence, true);
    expect(sendBackResumeOf(store, sb.ref, provider, 0)).toMatchObject({ sessionId: SESSION });
    const sbRun = startOn(sb.ref, { leaseId: "l-sb", branch: "feat/x", worktree: childWt, provider, model });
    store.stampRun(sbRun, { scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "p".repeat(32) });
    const sbSel = selectBuilderResume({
      store,
      taskId: sb.id,
      taskRef: sb.ref,
      runId: sbRun,
      provider,
      branch: "feat/x",
      worktree: childWt,
      baseRevision: "base",
      scopeDigest: store.getScope(sb.id)!.digest,
      profileDigest: "p".repeat(32),
      answersCount: 0,
    });
    expect(sbSel).toMatchObject({ kind: "resumed", cause: "send-back", sessionId: SESSION });
    const keptSb = codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), sb.ref)!;
    expect(readdirSync(join(keptSb, "2026", "12", "09"))).toEqual([`rollout-2026-12-09-${SESSION}.jsonl`]);
  });

  test("Pi repair draft and send-back carry only the single authorized Pi session file into the child task's isolated folder", () => {
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "pi", "anthropic/claude-sonnet-4-5", "test", T0);
    const srcRef = approvedTask("t-pi");
    const sourceWt = temp("br-src-"), childWt = temp("br-child-"), evidence = temp("br-ev-");
    const piSid = "pi_sess_01";
    const source = finishSourceBuild("t-pi", sourceWt, "pi", piSid, "q".repeat(32));

    const keptSrc = piSessionsFolder(store.databaseFile(), store.workspaceIdentity(), srcRef)!;
    mkdirSync(join(keptSrc, "--work--"), { recursive: true });
    writeFileSync(join(keptSrc, "--work--", `2026-12-09_${piSid}.jsonl`), `${JSON.stringify({ type: "session", id: piSid })}\n`);
    writeFileSync(join(keptSrc, "--work--", "2026-12-09_pi_other.jsonl"), `${JSON.stringify({ type: "session", id: "pi_other" })}\n`);

    const sb = makeRevision("t-pi", source, evidence, true);
    const sbRun = startOn(sb.ref, { leaseId: "l-pi-sb", branch: "feat/x", worktree: childWt, provider: "pi", model: "anthropic/claude-sonnet-4-5" });
    store.stampRun(sbRun, { scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "q".repeat(32) });

    const sel = selectBuilderResume({
      store,
      taskId: sb.id,
      taskRef: sb.ref,
      runId: sbRun,
      provider: "pi",
      branch: "feat/x",
      worktree: childWt,
      baseRevision: "base",
      scopeDigest: store.getScope(sb.id)!.digest,
      profileDigest: "q".repeat(32),
      answersCount: 0,
    });
    expect(sel).toMatchObject({ kind: "resumed", cause: "send-back", sessionId: piSid });
    const keptChild = piSessionsFolder(store.databaseFile(), store.workspaceIdentity(), sb.ref)!;
    expect(keptChild).not.toBe(keptSrc);
    expect(readdirSync(join(keptChild, "--work--"))).toEqual([`2026-12-09_${piSid}.jsonl`]);
  });

  test("Gemini stays cold on repairs, send-backs, and person revisions", () => {
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "gemini", "gemini-2.5-pro", "test", T0);
    approvedTask("t-gem");
    const sourceWt = temp("br-src-"), childWt = temp("br-child-"), evidence = temp("br-ev-");
    const source = finishSourceBuild("t-gem", sourceWt, "gemini", SESSION, "g".repeat(32));

    const rep = makeRepairDraft("t-gem", source, evidence);
    const repRun = startOn(rep.ref, { leaseId: "l-gr", branch: "feat/x", worktree: childWt, provider: "gemini", model: "gemini-2.5-pro" });
    store.stampRun(repRun, { scopeDigest: store.getScope(rep.id)!.digest, profileDigest: "g".repeat(32) });
    expect(bindRepairResume(store, repRun, source, SESSION)).toMatchObject({ ok: false });

    const sb = makeRevision("t-gem", source, evidence, true);
    const sbRun = startOn(sb.ref, { leaseId: "l-gs", branch: "feat/x", worktree: childWt, provider: "gemini", model: "gemini-2.5-pro" });
    store.stampRun(sbRun, { scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "g".repeat(32) });
    expect(sendBackResumeOf(store, sb.ref, "gemini", sbRun)).toEqual({ refused: "gemini can't resume a session" });
    expect(bindSendBackResume(store, sbRun, source, SESSION)).toMatchObject({ ok: false });

    const personRev = makeRevision("t-gem", source, evidence, false);
    const prRun = startOn(personRev.ref, { leaseId: "l-gp", branch: "feat/x", worktree: childWt, provider: "gemini", model: "gemini-2.5-pro" });
    store.stampRun(prRun, { scopeDigest: store.getScope(personRev.id)!.digest, profileDigest: "g".repeat(32) });
    expect(bindPersonRevisionResume(store, prRun, source, SESSION)).toMatchObject({ ok: false });
  });
});

describe("person revision resume and scope/profile drift guards", () => {
  test("resumes a direct parent session when scope terms and profileDigest match; refuses on profile or scope drift", () => {
    const srcRef = approvedTask("t-person", { touches: ["src/a.ts"], outOfScope: "billing" });
    const sourceWt = temp("br-src-"), revWt = temp("br-rev-"), evidence = temp("br-ev-");
    const profileA = profileDigestOf({ provider: "codex", model: "gpt-5.2", sandboxMode: "workspace-write", maxTurns: "unsupported", repairMaxTurns: "unsupported", timeoutSeconds: 600, repairTimeoutSeconds: 300, repairModel: "gpt-5.2" });
    const profileB = profileDigestOf({ provider: "codex", model: "gpt-5.6", sandboxMode: "workspace-write", maxTurns: "unsupported", repairMaxTurns: "unsupported", timeoutSeconds: 600, repairTimeoutSeconds: 300, repairModel: "gpt-5.6" });
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "codex", "gpt-5.2", "test", T0);

    const source = finishSourceBuild("t-person", sourceWt, "codex", SESSION, profileA);
    const keptSrc = codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), srcRef)!;
    mkdirSync(join(keptSrc, "2026"), { recursive: true });
    writeFileSync(join(keptSrc, "2026", `rollout-${SESSION}.jsonl`), "person-source\n");

    // 1. Same profile & unchanged inherited scope -> resumes!
    const rev1 = makeRevision("t-person", source, evidence, false);
    const run1 = startOn(rev1.ref, { leaseId: "l-p1", branch: "feat/x", worktree: revWt, provider: "codex", model: "gpt-5.2" });
    store.stampRun(run1, { scopeDigest: store.getScope(rev1.id)!.digest, profileDigest: profileA });
    const sel1 = selectBuilderResume({
      store,
      taskId: rev1.id,
      taskRef: rev1.ref,
      runId: run1,
      provider: "codex",
      branch: "feat/x",
      worktree: revWt,
      baseRevision: "base",
      scopeDigest: store.getScope(rev1.id)!.digest,
      profileDigest: profileA,
      answersCount: 0,
    });
    expect(sel1).toMatchObject({ kind: "resumed", cause: "person-revision", sessionId: SESSION });
    expect(store.getRun(run1)).toMatchObject({ parentRun: source, sessionId: SESSION });

    // 2. Profile drift -> refused, nothing copied into rev2's kept folder!
    const rev2 = makeRevision("t-person", source, evidence, false);
    const run2 = startOn(rev2.ref, { leaseId: "l-p2", branch: "feat/x", worktree: revWt, provider: "codex", model: "gpt-5.2" });
    store.stampRun(run2, { scopeDigest: store.getScope(rev2.id)!.digest, profileDigest: profileB });
    const sel2 = selectBuilderResume({
      store,
      taskId: rev2.id,
      taskRef: rev2.ref,
      runId: run2,
      provider: "codex",
      branch: "feat/x",
      worktree: revWt,
      baseRevision: "base",
      scopeDigest: store.getScope(rev2.id)!.digest,
      profileDigest: profileB,
      answersCount: 0,
    });
    expect(sel2).toMatchObject({ kind: "cold" });
    expect(store.getRun(run2)?.parentRun).toBeNull();
    expect(existsSync(codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), rev2.ref)!)).toBe(false);

    // 3. Scope drift (widened touches / changed outOfScope) -> refused, nothing copied!
    const rev3 = makeRevision("t-person", source, evidence, false);
    propose(store, { taskId: rev3.id, goal: store.getScope(rev3.id)!.goal, touches: ["src/a.ts", "src/billing.ts"], outOfScope: null, now: T0 });
    expect(approve(store, rev3.id, "alex", T0, store.getScope(rev3.id)!.digest, token).ok).toBe(true);
    const run3 = startOn(rev3.ref, { leaseId: "l-p3", branch: "feat/x", worktree: revWt, provider: "codex", model: "gpt-5.2" });
    store.stampRun(run3, { scopeDigest: store.getScope(rev3.id)!.digest, profileDigest: profileA });
    const sel3 = selectBuilderResume({
      store,
      taskId: rev3.id,
      taskRef: rev3.ref,
      runId: run3,
      provider: "codex",
      branch: "feat/x",
      worktree: revWt,
      baseRevision: "base",
      scopeDigest: store.getScope(rev3.id)!.digest,
      profileDigest: profileA,
      answersCount: 0,
    });
    expect(sel3).toMatchObject({ kind: "cold" });
    expect(store.getRun(run3)?.parentRun).toBeNull();
    expect(existsSync(codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), rev3.ref)!)).toBe(false);
  });

  test("send-back refuses on profile drift BEFORE copying any transcript and rolls back binding if file is missing", () => {
    const srcRef = approvedTask("t-sb-drift");
    const sourceWt = temp("br-src-"), revWt = temp("br-rev-"), evidence = temp("br-ev-");
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "codex", "gpt-5.2", "test", T0);
    const source = finishSourceBuild("t-sb-drift", sourceWt, "codex", SESSION, "a".repeat(32));
    const keptSrc = codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), srcRef)!;
    mkdirSync(join(keptSrc, "2026"), { recursive: true });
    writeFileSync(join(keptSrc, "2026", `rollout-${SESSION}.jsonl`), "source-file\n");

    const sb = makeRevision("t-sb-drift", source, evidence, true);
    const driftedRun = startOn(sb.ref, { leaseId: "l-d1", branch: "feat/x", worktree: revWt, provider: "codex", model: "gpt-5.2" });
    store.stampRun(driftedRun, { scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "b".repeat(32) });
    const drifted = selectBuilderResume({
      store,
      taskId: sb.id,
      taskRef: sb.ref,
      runId: driftedRun,
      provider: "codex",
      branch: "feat/x",
      worktree: revWt,
      baseRevision: "base",
      scopeDigest: store.getScope(sb.id)!.digest,
      profileDigest: "b".repeat(32),
      answersCount: 0,
    });
    expect(drifted).toMatchObject({ kind: "cold", note: freshSessionNote("the build settings changed") });
    expect(store.getRun(driftedRun)?.parentRun).toBeNull();
    // Transactional proof failed first -> zero bytes copied into child's kept folder!
    expect(existsSync(codexSessionsFolder(store.databaseFile(), store.workspaceIdentity(), sb.ref)!)).toBe(false);

    // Now remove source file and retry with matching profile: transactional bind rolls back cleanly via clearUnstartedResume.
    rmSync(keptSrc, { recursive: true, force: true });
    const missingRun = startOn(sb.ref, { leaseId: "l-d2", branch: "feat/x", worktree: revWt, provider: "codex", model: "gpt-5.2" });
    store.stampRun(missingRun, { scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "a".repeat(32) });
    const missing = selectBuilderResume({
      store,
      taskId: sb.id,
      taskRef: sb.ref,
      runId: missingRun,
      provider: "codex",
      branch: "feat/x",
      worktree: revWt,
      baseRevision: "base",
      scopeDigest: store.getScope(sb.id)!.digest,
      profileDigest: "a".repeat(32),
      answersCount: 0,
    });
    expect(missing).toMatchObject({ kind: "cold", note: freshSessionNote("the earlier session's saved files are gone") });
    expect(store.getRun(missingRun)?.parentRun).toBeNull();
    expect(store.getRun(missingRun)?.sessionId).toBeNull();
  });
});

describe("ACP pre-prompt vs post-prompt fallback boundaries", () => {
  test("acpParse distinguishes pre-prompt session-load-failed from post-prompt failures via promptSent", () => {
    const convLoadFail = createAcpConversation({
      cwd: "/work/new",
      prompt: "fix it",
      model: "fake/model",
      expect: { name: "FakeCode", version: "1.0.0" },
      resumeSession: "ses_1",
    });
    const [init] = convLoadFail.start().map(line => JSON.parse(line) as { id: number });
    const loadReq = convLoadFail.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: init!.id,
      result: { protocolVersion: 1, agentInfo: { name: "FakeCode", version: "1.0.0" }, agentCapabilities: { loadSession: true }, authMethods: [] },
    })).send.map(line => JSON.parse(line) as { id: number; method: string; params: { cwd: string } });
    expect(loadReq[0]).toMatchObject({ method: "session/load", params: { cwd: "/work/new" } });
    convLoadFail.receive(JSON.stringify({ jsonrpc: "2.0", id: loadReq[0]!.id, error: { code: -32001, message: "session not found" } }));
    const parsedFail = acpParse(convLoadFail.retained());
    expect(parsedFail).toMatchObject({ failureKind: "session-load-failed", sessionLoaded: false, promptSent: false });

    const convPromptFail = createAcpConversation({
      cwd: "/work/new",
      prompt: "fix it",
      model: "fake/model",
      expect: { name: "FakeCode", version: "1.0.0" },
      resumeSession: "ses_1",
    });
    const [i2] = convPromptFail.start().map(line => JSON.parse(line) as { id: number });
    const [l2] = convPromptFail.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: i2!.id,
      result: { protocolVersion: 1, agentInfo: { name: "FakeCode", version: "1.0.0" }, agentCapabilities: { loadSession: true }, authMethods: [] },
    })).send.map(line => JSON.parse(line) as { id: number });
    const [setCfg] = convPromptFail.receive(JSON.stringify({
      jsonrpc: "2.0",
      id: l2!.id,
      result: { sessionId: "ses_1" },
    })).send.map(line => JSON.parse(line) as { id: number; method: string });
    const p2 = setCfg!.method === "session/set_config_option"
      ? (convPromptFail.receive(JSON.stringify({
        jsonrpc: "2.0",
        id: setCfg!.id,
        result: {
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "fake/model",
            options: [{ value: "fake/model", name: "Fake" }],
          }],
        },
      })).send.map(line => JSON.parse(line) as { id: number; method: string })[0])
      : setCfg;
    expect(p2!.method).toBe("session/prompt");
    convPromptFail.receive(JSON.stringify({ jsonrpc: "2.0", id: p2!.id, error: { code: -32000, message: "provider failed mid-prompt" } }));
    const parsedPromptFail = acpParse(convPromptFail.retained());
    expect(parsedPromptFail).toMatchObject({ sessionLoaded: true, promptSent: true, promptConsumed: false });
  });

  test("invokeAgent withdraws provider start on pre-prompt session-load-failed and NEVER withdraws once session/prompt ran", async () => {
    const repoDir = realpathSync(temp("br-acp-repo-"));
    const wtRoot = realpathSync(temp("br-acp-wts-"));
    const wt = join(wtRoot, "wt1");
    const runGit = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
    runGit(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "hi\n");
    runGit(repoDir, "add", ".");
    runGit(repoDir, "commit", "-q", "-m", "init");
    runGit(repoDir, "worktree", "add", "-q", "-b", "feat/x", wt);
    register(store, { name: "builder-acp", host: "h", capacity: 4, repos: [repoDir], now: T0, newToken: () => "tok-builder-acp" });

    store.setPhaseConfig("installation", "build", "opencode", "fake/model", "test", T0);
    store.setPhaseConfig("installation", "repair", "opencode", "fake/model", "test", T0);
    store.declareAcpBilling({ provider: "opencode", runner: "builder-acp", model: "fake/model", kind: "plan", by: "alex" }, T0);
    const launch = launchOf(realpathSync("/bin/echo"), process.env["PATH"] ?? "");
    if ("problem" in launch) throw new Error(launch.problem);
    store.recordAcpAttestation({
      provider: "opencode",
      runner: "builder-acp",
      launch,
      agent: { name: "FakeCode", version: "1.0.0" },
      cliVersion: "1.0.0",
      models: ["fake/model"],
      checks: ["test"],
      recordedBy: "alex",
    }, T0);
    const ref = approvedTask("t-acp-gate", { repo: repoDir });
    store.saveWorktree({ path: wt, repo: repoDir, branch: "feat/x", runner: "builder-acp", taskRef: ref, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
    expect(acquire(store, ref, "builder-acp", { token: "tok-builder-acp", now: T0, ttlMs: 3_600_000, newLeaseId: () => "l-acp" }).ok).toBe(true);

    const startAcpRun = () => {
      const auth = store.routeAuthorityFor(ref, "builder");
      return store.startRun({ taskRef: ref, runner: "builder-acp", leaseId: "l-acp", branch: "feat/x", worktree: wt, now: T0, ...(auth?.ok ? { route: auth.stamp } : {}) });
    };

    // 1. Pre-prompt session-load-failed -> withdraws provider_started_at so clearUnstartedResume succeeds.
    const runPre = startAcpRun();
    store.stampRun(runPre, { sessionId: "ses_old" });
    const preOut = await invokeAgent(
      store,
      runPre,
      { provider: "opencode", model: "fake/model" },
      { phase: "build", brief: "fix", maxTurns: 5, permissionMode: "auto", skipPermissions: false, resumeSession: "ses_old" },
      {
        cwd: wt,
        clock: () => T0,
        runner: async () => ({
          ...OK,
          code: 1,
          stdout: [
            JSON.stringify({ type: "acp.agent", name: "FakeCode", version: "1.0.0" }),
            JSON.stringify({ type: "acp.capabilities", loadSession: true }),
            JSON.stringify({ type: "acp.failure", kind: "session-load-failed", text: "session/load: unknown session" }),
          ].join("\n") + "\n",
        }),
      },
    );
    expect(preOut, JSON.stringify(preOut)).toMatchObject({ kind: "refused", reason: "provider-protocol", acp: { failureKind: "session-load-failed", promptSent: false } });
    expect(store.getRun(runPre)?.providerStartedAt).toBeNull();
    expect(clearUnstartedResume(store, runPre)).toBe(true);

    // 2. Post-prompt failure (promptSent: true) -> provider_started_at stays stamped; clearUnstartedResume refuses!
    const runPost = startAcpRun();
    store.stampRun(runPost, { sessionId: "ses_old" });
    const postOut = await invokeAgent(
      store,
      runPost,
      { provider: "opencode", model: "fake/model" },
      { phase: "build", brief: "fix", maxTurns: 5, permissionMode: "auto", skipPermissions: false, resumeSession: "ses_old" },
      {
        cwd: wt,
        clock: () => T0,
        runner: async () => ({
          ...OK,
          code: 1,
          stdout: [
            JSON.stringify({ type: "acp.agent", name: "FakeCode", version: "1.0.0" }),
            JSON.stringify({ type: "acp.capabilities", loadSession: true }),
            JSON.stringify({ type: "acp.session", sessionId: "ses_old", loaded: true }),
            JSON.stringify({ type: "acp.prompt_sent" }),
            JSON.stringify({ type: "acp.failure", kind: "session-load-failed", text: "spoofed late failure" }),
          ].join("\n") + "\n",
        }),
      },
    );
    expect(postOut.kind).toBe("ran");
    expect(store.getRun(runPost)?.providerStartedAt).not.toBeNull();
    expect(clearUnstartedResume(store, runPost)).toBe(false);
  });

  test("carryCodexSession and carryPiSession stay isolated on disk even when workspace has multiple tasks", () => {
    const aRef = approvedTask("t-iso-a");
    const bRef = approvedTask("t-iso-b");
    const piA = piSessionsFolder(store.databaseFile(), store.workspaceIdentity(), aRef)!;
    mkdirSync(join(piA, "--dir--"), { recursive: true });
    writeFileSync(join(piA, "--dir--", "2026-12-09_good_id.jsonl"), `${JSON.stringify({ type: "session", id: "good_id" })}\n`);
    writeFileSync(join(piA, "--dir--", "2026-12-09_other_id.jsonl"), `${JSON.stringify({ type: "session", id: "other_id" })}\n`);
    expect(carryPiSession(store, aRef, bRef, "good_id")).toBeNull();
    const piB = piSessionsFolder(store.databaseFile(), store.workspaceIdentity(), bRef)!;
    expect(readdirSync(join(piB, "--dir--"))).toEqual(["2026-12-09_good_id.jsonl"]);
    expect(carryCodexSession(store, aRef, bRef, "../../escape")).toContain("isn't one Toolroll can resume");
  });

  test("BLOCKER 4 — ACP cross-task send-backs and sibling person revisions stay cold (never share a mutable ACP session)", () => {
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "opencode", "fake/model", "test", T0);
    approvedTask("t-acp-iso");
    const sourceWt = temp("br-acp-src-"), sibAWt = temp("br-acp-a-"), sibBWt = temp("br-acp-b-"), evidence = temp("br-acp-ev-");
    const source = finishSourceBuild("t-acp-iso", sourceWt, "opencode", "ses_shared_acp", "p".repeat(32));

    // Sibling person revisions A and B MUST NOT bind the same mutable ACP session.
    const sibA = makeRevision("t-acp-iso", source, evidence, false);
    const sibB = makeRevision("t-acp-iso", source, evidence, false);
    const runA = startOn(sibA.ref, { leaseId: "l-acp-a", branch: "feat/a", worktree: sibAWt, provider: "opencode", model: "fake/model" });
    const runB = startOn(sibB.ref, { leaseId: "l-acp-b", branch: "feat/b", worktree: sibBWt, provider: "opencode", model: "fake/model" });
    store.stampRun(runA, { scopeDigest: store.getScope(sibA.id)!.digest, profileDigest: "p".repeat(32) });
    store.stampRun(runB, { scopeDigest: store.getScope(sibB.id)!.digest, profileDigest: "p".repeat(32) });

    expect(bindPersonRevisionResume(store, runA, source, "ses_shared_acp")).toMatchObject({ ok: false });
    expect(bindPersonRevisionResume(store, runB, source, "ses_shared_acp")).toMatchObject({ ok: false });
    const selA = selectBuilderResume({
      store, taskId: sibA.id, taskRef: sibA.ref, runId: runA, provider: "opencode", branch: "feat/a", worktree: sibAWt,
      baseRevision: "base", scopeDigest: store.getScope(sibA.id)!.digest, profileDigest: "p".repeat(32), answersCount: 0,
    });
    const selB = selectBuilderResume({
      store, taskId: sibB.id, taskRef: sibB.ref, runId: runB, provider: "opencode", branch: "feat/b", worktree: sibBWt,
      baseRevision: "base", scopeDigest: store.getScope(sibB.id)!.digest, profileDigest: "p".repeat(32), answersCount: 0,
    });
    expect(selA).toMatchObject({ kind: "cold" });
    expect(selB).toMatchObject({ kind: "cold" });
    expect(store.getRun(runA)?.parentRun).toBeNull();
    expect(store.getRun(runB)?.parentRun).toBeNull();

    // Automatic review send-back on ACP also stays cold (no isolated snapshot/fork).
    const sb = makeRevision("t-acp-iso", source, evidence, true);
    const sbRun = startOn(sb.ref, { leaseId: "l-acp-sb", branch: "feat/sb", worktree: sibAWt, provider: "opencode", model: "fake/model" });
    store.stampRun(sbRun, { scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "p".repeat(32) });
    expect(bindSendBackResume(store, sbRun, source, "ses_shared_acp")).toMatchObject({ ok: false });
    expect(selectBuilderResume({
      store, taskId: sb.id, taskRef: sb.ref, runId: sbRun, provider: "opencode", branch: "feat/sb", worktree: sibAWt,
      baseRevision: "base", scopeDigest: store.getScope(sb.id)!.digest, profileDigest: "p".repeat(32), answersCount: 0,
    })).toMatchObject({ kind: "cold" });
  });

  test("BLOCKER 5 — legacy 0.9.158 family-keyed Pi caches are never read and are cleaned by keptPiSessions; cold Pi starts unseeded", () => {
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "pi", "anthropic/claude-sonnet-4-5", "test", T0);
    const rootRef = approvedTask("t-pi-legacy");
    const identity = store.workspaceIdentity();
    // Plant a legacy 0.9.158 family-keyed Pi cache folder using the pre-0.9.159 hash domain (`pi-sessions:${id}:${gen}:${rootRef}`).
    const legacyName = createHash("sha256").update(`pi-sessions:${identity.id}:${identity.recoveryGeneration}:${rootRef}`, "utf8").digest("hex").slice(0, 32);
    const legacyDir = join(realpathSync(dbDir), PI_SESSIONS_DIR, legacyName);
    mkdirSync(join(legacyDir, "--work--"), { recursive: true });
    writeFileSync(join(legacyDir, "--work--", "2026-12-08_ses_legacy_fam.jsonl"), `${JSON.stringify({ type: "session", id: "ses_legacy_fam" })}\n`);

    const childRef = approvedTask("t-pi-child");
    // 1. piSessionsFolder uses the v2 task-scoped namespace, never the legacy family cache folder.
    const v2Root = piSessionsFolder(store.databaseFile(), identity, rootRef)!;
    expect(v2Root).not.toBe(legacyDir);
    // 2. carryPiSession refuses to carry from the legacy family folder (child starts cold).
    expect(carryPiSession(store, rootRef, childRef, "ses_legacy_fam")).toBe("the earlier session's saved files are gone");
    // 3. keptPiSessions prunes/deletes the legacy family folder on disk.
    expect(keptPiSessions(store, rootRef)).toBe(v2Root);
    expect(existsSync(legacyDir)).toBe(false);
    // 4. Cold Pi launch (`seed: false`) gets an empty sessions dir even if the task folder holds an earlier session.
    mkdirSync(join(v2Root, "--work--"), { recursive: true });
    writeFileSync(join(v2Root, "--work--", "2026-12-09_ses_prev.jsonl"), `${JSON.stringify({ type: "session", id: "ses_prev" })}\n`);
    const fakeHome = temp("br-pihome-");
    mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(fakeHome, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "k" } }));
    const coldHome = isolatedPiHome(piCredentialSnapshot("anthropic/claude-sonnet-4-5", fakeHome), fakeHome, temp("br-pirun-"), { sessions: v2Root, seed: false });
    try {
      expect(readdirSync(join(coldHome.dir, "sessions"))).toEqual([]);
    } finally {
      coldHome.cleanup();
    }
  });

  test("BLOCKER 4b + FOLLOW-UP 10 — ACP repair enforces global single-consumer exclusion and session-load-failed stays durably consumed", () => {
    for (const phase of ["build", "repair"] as const) store.setPhaseConfig("installation", phase, "opencode", "fake/model", "test", T0);
    approvedTask("t-acp-rep");
    const sourceWt = temp("br-acp-rsrc-"), repWt = temp("br-acp-r1-"), evidence = temp("br-acp-rev-");
    const source = finishSourceBuild("t-acp-rep", sourceWt, "opencode", "ses_acp_only_one", "p".repeat(32));

    // Repair draft 1 binds ACP source session, then fails pre-prompt with session-load-failed and rolls back with consumption.
    const rep1 = makeRepairDraft("t-acp-rep", source, evidence);
    const run1 = startOn(rep1.ref, { leaseId: "l-ar1", branch: "feat/r1", worktree: repWt, provider: "opencode", model: "fake/model" });
    store.stampRun(run1, { scopeDigest: store.getScope(rep1.id)!.digest, profileDigest: "p".repeat(32) });
    expect(bindRepairResume(store, run1, source, "ses_acp_only_one")).toEqual({ ok: true });
    expect(clearUnstartedResume(store, run1, { consumedSourceRun: source, now: T0 })).toBe(true);
    expect(store.getRun(run1)).toMatchObject({ parentRun: null, sessionId: null });
    // Even if fallback launch subsequently writes run_tool (tools/skipped), consumption survives!
    store.recordRunTools(run1, JSON.stringify({ tools: [], skipped: [] }), T0);
    store.finishRun(run1, { outcome: "failed", reason: "provider-error", now: T0 });

    // A second attempt on the same repair draft MUST NOT retry the dead ACP session (durably consumed!).
    const run2 = startOn(rep1.ref, { leaseId: "l-ar2", branch: "feat/r1", worktree: repWt, provider: "opencode", model: "fake/model" });
    store.stampRun(run2, { scopeDigest: store.getScope(rep1.id)!.digest, profileDigest: "p".repeat(32) });
    expect(bindRepairResume(store, run2, source, "ses_acp_only_one")).toMatchObject({ ok: false });
    expect(selectBuilderResume({
      store, taskId: rep1.id, taskRef: rep1.ref, runId: run2, provider: "opencode", branch: "feat/r1", worktree: repWt,
      baseRevision: "base", scopeDigest: store.getScope(rep1.id)!.digest, profileDigest: "p".repeat(32), answersCount: 0,
    })).toMatchObject({ kind: "cold" });
  });
});
