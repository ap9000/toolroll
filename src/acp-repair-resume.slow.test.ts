/**
 * ACP repair session handling (Slice D1, security isolation):
 * - Failed-check ACP repairs NEVER resume a persistent ACP session via `session/load` (another repair could have
 *   mutated it); they always launch cold via `session/new` carrying the full build transcript and handoff, and record
 *   the limitation on the repair run.
 * - Repair stays pinned to the build's provider even if the project's default builder switches to another provider.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { launchOf } from "./acp-attest.js";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { build, NO_SESSION_RESUME_NOTE } from "./builder.js";
import { acquire } from "./claim.js";
import { writeEvidenceFile } from "./evidence.js";
import { legOf, routeFromJson } from "./phase-routing.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { selectBuilderResume } from "./send-back-resume.js";
import { bindRepairResume, openStore, recordRunAcpCapabilities, runAcpCapabilities, type Store } from "./store.js";

const T0 = new Date("2026-12-04T12:00:00.000Z");
const later = (ms: number) => new Date(T0.getTime() + ms);
const TTL = 10 * 365 * 24 * 3600 * 1000;
const RUNNER = "builder-1";
const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const FIXTURE = join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs");

let dir: string;
let repo: string;
let evidence: string;
let store: Store;
let password: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).trim();
}

function writeFakeAgent(name: string, mode: "handoff" | "no-load-session"): string {
  const folder = join(dir, "agent");
  mkdirSync(folder, { recursive: true });
  const target = join(folder, name);
  const src = readFileSync(FIXTURE, "utf8");
  const injected = src.replace(
    'let mode = process.env.FAKE_ACP ?? "auto";',
    `let mode = ${JSON.stringify(mode)};\nprocess.env.FAKE_ACP_LOG = process.cwd() + "/.acp-trace-" + process.cwd().split("/").at(-1) + ".log";`,
  );
  writeFileSync(target, injected, { mode: 0o755 });
  return target;
}

function attestAgent(agentPath: string): void {
  const launch = launchOf(realpathSync(agentPath), process.env["PATH"] ?? "");
  if ("problem" in launch) throw new Error(launch.problem);
  store.recordAcpAttestation(
    {
      provider: "opencode",
      runner: RUNNER,
      launch,
      agent: { name: "FakeCode", version: "1.0.0" },
      cliVersion: "1.0.0",
      models: ["fake/model"],
      checks: ["test"],
      recordedBy: "alex",
    },
    T0,
  );
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-acp-repair-")));
  evidence = join(dir, "evidence");
  mkdirSync(evidence, { recursive: true });
  repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  // CI has no global git identity: the repository names one, so the build's own commit can be made.
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Toolroll Test");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  mkdirSync(join(dir, "state", "worktrees"), { recursive: true });

  store = openStore(join(dir, "state", "state.db"));
  const owner = addApprover(store, "alex", T0);
  if (!owner.ok) throw new Error("owner");
  password = owner.token;
  store.setPhaseConfig("installation", "plan", "claude", "sonnet", "alex", T0);
  store.setPhaseConfig("installation", "build", "opencode", "fake/model", "alex", T0);
  store.setPhaseConfig("installation", "review", "claude", "sonnet", "alex", T0);
  register(store, { name: RUNNER, host: "test", capacity: 4, repos: [repo], now: T0, newToken: () => `tok-${RUNNER}` });
  store.declareAcpBilling({ provider: "opencode", runner: RUNNER, model: "fake/model", kind: "plan", by: "alex" }, T0);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function createApprovedTask(id: string): { ref: number; digest: string } {
  store.createTask({ id, title: `Task ${id}` }, T0);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo, {}, T0);
  const sc = propose(store, {
    taskId: id,
    goal: "Update done.txt cleanly.",
    touches: ["done.txt"],
    acceptance: [{ id: "c1", statement: "done.txt exists and checks pass", how: "npm test", evidence: ["check"] }],
    now: T0,
  });
  const yes = approve(store, id, "alex", T0, sc.digest, password);
  if (!yes.ok) throw new Error(`approve ${id}: ${yes.reason}`);
  return { ref, digest: sc.digest };
}

function draftRepair(sourceTaskId: string, sourceRunId: number, sourceDigest: string, at: Date): string {
  const head = store.getRun(sourceRunId)?.headRevision ?? git(repo, "rev-parse", "HEAD");
  const briefBytes = Buffer.from(JSON.stringify({
    schema: 1,
    kind: "criterion-repair",
    sourceTask: sourceTaskId,
    sourceRun: sourceRunId,
    sourceScopeDigest: sourceDigest,
    head,
    rootTask: sourceTaskId,
    attempt: 1,
    unresolved: [{ id: "check", statement: "project check failed" }],
    reviewerContradictions: [],
  }, null, 2), "utf8");
  const key = writeEvidenceFile(evidence, sourceRunId, `repair-brief-${sourceRunId}-1.json`, briefBytes);
  const drafted = store.openRepairDraft(
    {
      source: { task: sourceTaskId, run: sourceRunId, scopeDigest: sourceDigest },
      brief: { evidenceRoot: evidence, key, sha256: createHash("sha256").update(briefBytes).digest("hex"), bytes: briefBytes.length, capture: "machine-authored repair brief" },
      child: { title: `Fix failed checks for ${sourceTaskId}`, repair: "Diagnose the saved failed project check and repair within the original scope." },
      rootTask: sourceTaskId,
      attempt: 1,
      basis: "human",
      modeDigest: null,
      unresolved: ["check"],
    },
    at,
  );
  if (!drafted.ok) throw new Error(`openRepairDraft: ${drafted.detail}`);
  return drafted.id;
}

describe("repair stays on the build's provider and binds resume strictly", () => {
  test("openRepairDraft pins repair to the source build's provider and model even when the project's default builder changed", () => {
    const { ref, digest } = createApprovedTask("t-pin");
    const wt = join(dir, "state", "worktrees", "wt-pin");
    git(repo, "worktree", "add", "-q", "-b", "task/t-pin", wt);
    const took = acquire(store, ref, RUNNER, { now: T0, token: `tok-${RUNNER}`, newLeaseId: () => "lease-pin", ttlMs: TTL });
    if (!took.ok) throw new Error(took.reason);
    const auth = store.routeAuthorityFor(ref, "builder");
    if (auth === null || !auth.ok) throw new Error("authority");
    const runId = store.startRun({ taskRef: ref, leaseId: "lease-pin", runner: RUNNER, branch: "task/t-pin", worktree: wt, route: auth.stamp, now: T0 });
    store.stampRun(runId, { sessionId: "ses_pin_1", scopeDigest: digest });
    store.recordOutcomeFacts(runId, { headRevision: git(wt, "rev-parse", "HEAD") });
    store.finishRun(runId, { outcome: "built", committed: true, now: later(1_000) });

    // Switch project's default builder (and repair) to Claude BEFORE drafting repair.
    store.setPhaseConfig(repo, "build", "claude", "opus", "alex", later(2_000));
    store.setPhaseConfig(repo, "repair", "claude", "opus", "alex", later(2_000));

    const repairTaskId = draftRepair("t-pin", runId, digest, later(3_000));
    const repairScope = store.getScope(repairTaskId)!;
    expect(repairScope.profileState).toBe("resolved");
    const repairRoute = routeFromJson(repairScope.proposedRouteJson!)!;
    // Repair stays on opencode · fake/model (never switches to Claude).
    expect(legOf(repairRoute, "build")).toMatchObject({ provider: "opencode", model: "fake/model" });
    expect(legOf(repairRoute, "repair")).toMatchObject({ provider: "opencode", model: "fake/model" });

    // ACP repairs never bind a persistent session; selectBuilderResume starts cold with transcript handoff.
    const repairRef = store.refFor("built-in", repairTaskId).id;
    const yes = approve(store, repairTaskId, "alex", later(4_000), repairScope.digest, password);
    if (!yes.ok) throw new Error(yes.reason);
    const took2 = acquire(store, repairRef, RUNNER, { now: later(5_000), token: `tok-${RUNNER}`, newLeaseId: () => "lease-pin-2", ttlMs: TTL });
    if (!took2.ok) throw new Error(took2.reason);
    const auth2 = store.routeAuthorityFor(repairRef, "builder");
    if (auth2 === null || !auth2.ok) throw new Error("authority2");
    const repairRun = store.startRun({ taskRef: repairRef, leaseId: "lease-pin-2", runner: RUNNER, branch: "task/t-pin-v2", worktree: wt, route: auth2.stamp, now: later(5_000) });
    expect(bindRepairResume(store, repairRun, runId, "ses_wrong")).toMatchObject({ ok: false });
    expect(bindRepairResume(store, repairRun, runId, "ses_pin_1")).toMatchObject({ ok: false });
    expect(store.getRun(repairRun)?.parentRun).toBeNull();
    expect(store.getRun(repairRun)?.sessionId).toBeNull();
    expect(selectBuilderResume({
      store,
      taskId: repairTaskId,
      taskRef: repairRef,
      runId: repairRun,
      provider: "opencode",
      branch: "task/t-pin-v2",
      worktree: wt,
      baseRevision: git(wt, "rev-parse", "HEAD"),
      scopeDigest: repairScope.digest,
      profileDigest: "",
      answersCount: 0,
    })).toEqual({ kind: "cold", repairTranscriptFallbackRun: runId, note: null });
    expect(store.getRun(repairRun)?.parentRun).toBeNull();
    expect(store.getRun(repairRun)?.sessionId).toBeNull();
  });
});

describe.skipIf(!FENCED)("end-to-end ACP failed-check repair inside the OS fence", () => {
  async function runBuild(taskId: string, branch: string, worktreeName: string, baseBranch: string, verifyExit: number, at: Date): Promise<{ runId: number; worktree: string; trace: string[]; rawTrace: string }> {
    const ref = store.refFor("built-in", taskId).id;
    const worktree = join(dir, "state", "worktrees", worktreeName);
    git(repo, "worktree", "add", "-q", "-b", branch, worktree, baseBranch);
    const leaseId = `lease-${worktreeName}`;
    const took = acquire(store, ref, RUNNER, { now: at, token: `tok-${RUNNER}`, newLeaseId: () => leaseId, ttlMs: TTL });
    if (!took.ok) throw new Error(`acquire ${taskId}: ${took.reason}`);
    store.saveWorktree({ path: worktree, repo, branch, runner: RUNNER, taskRef: ref, createdAt: at.toISOString(), leasedAt: at.toISOString(), releasedAt: null, verified: true });
    const auth = store.routeAuthorityFor(ref, "builder");
    if (auth === null || !auth.ok) throw new Error(`routeAuthority ${taskId}`);
    const runId = store.startRun({ taskRef: ref, leaseId, runner: RUNNER, branch, worktree, route: auth.stamp, now: at });
    const res = await build(store, {
      taskId,
      taskRef: ref,
      runner: RUNNER,
      leaseId,
      runnerToken: `tok-${RUNNER}`,
      worktree,
      branch,
      now: at,
      clock: () => at,
      runId,
      evidenceRoot: evidence,
      provider: "opencode",
      model: "fake/model",
      verify: async () => ({ code: verifyExit, stdout: verifyExit === 0 ? "PASS" : "FAIL src/app.test.ts", stderr: "", timedOut: false, notFound: false }),
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const tracePath = join(worktree, `.acp-trace-${basename(worktree)}.log`);
    const rawTrace = existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "";
    const trace = rawTrace === "" ? [] : rawTrace.trim().split("\n");
    return { runId, worktree, trace, rawTrace };
  }

  test("a failed-check repair starts cold via session/new with full build transcript and handoff even when the ACP agent advertises loadSession", async () => {
    attestAgent(writeFakeAgent("fake-acp-load", "handoff"));
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, T0);
    const { digest } = createApprovedTask("t-acp-1");

    // Pass 1: build writes done.txt, commits, verification fails.
    const first = await runBuild("t-acp-1", "task/t-acp-1", "wt-1", "main", 1, T0);
    const buildRun = store.getRun(first.runId)!;
    expect(buildRun.sessionId).toBe("ses_fake_1");
    expect(runAcpCapabilities(store, first.runId)).toEqual({ loadSession: true });
    expect(first.trace).toContain("session/new");
    expect(first.trace).not.toContain("session/load");

    // Change the project's default builder to Claude between build and repair: repair still stays on opencode!
    store.setPhaseConfig(repo, "build", "claude", "opus", "alex", later(1_000));

    // Draft and approve the repair task.
    const repairTaskId = draftRepair("t-acp-1", first.runId, digest, later(2_000));
    const repairScope = store.getScope(repairTaskId)!;
    expect(legOf(routeFromJson(repairScope.proposedRouteJson!)!, "build")).toMatchObject({ provider: "opencode", model: "fake/model" });
    const yes = approve(store, repairTaskId, "alex", later(3_000), repairScope.digest, password);
    if (!yes.ok) throw new Error(yes.reason);

    // Pass 2: repair runs from the build branch and MUST start cold via session/new (never session/load),
    // carrying the full build transcript and handoff.
    const repair = await runBuild(repairTaskId, "task/t-acp-1-v2", "wt-2", "task/t-acp-1", 0, later(4_000));
    const repairRun = store.getRun(repair.runId)!;
    expect(repairRun.parentRun).toBeNull();
    expect(repair.trace.filter(line => line === "initialize").length).toBe(1);
    expect(repair.trace).toContain("session/new");
    expect(repair.trace).not.toContain("session/load");
    expect(repair.trace).not.toContain("load:ses_fake_1");
    expect(repair.rawTrace).toContain("Initial build transcript marker: wrote done.txt.");
    expect(repair.rawTrace).toContain("Initial build completed.");
    expect(readFileSync(join(repair.worktree, "done.txt"), "utf8")).toBe("repaired-fresh\n");
    expect(store.notesForRun(repair.runId).some(one => one.note === NO_SESSION_RESUME_NOTE)).toBe(true);
  }, 60_000);

  test("an ACP agent without loadSession falls back to a fresh session with full build transcript and handoff, and says so on the task", async () => {
    attestAgent(writeFakeAgent("fake-acp-noload", "no-load-session"));
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, T0);
    const { digest } = createApprovedTask("t-acp-noload");

    // Pass 1: build runs on agent that omits loadSession from initialize.
    const first = await runBuild("t-acp-noload", "task/t-acp-noload", "wt-nl-1", "main", 1, T0);
    expect(store.getRun(first.runId)?.sessionId).toBe("ses_fake_1");
    expect(runAcpCapabilities(store, first.runId)).toEqual({ loadSession: false });

    // Draft and approve repair.
    const repairTaskId = draftRepair("t-acp-noload", first.runId, digest, later(2_000));
    const repairScope = store.getScope(repairTaskId)!;
    const yes = approve(store, repairTaskId, "alex", later(3_000), repairScope.digest, password);
    if (!yes.ok) throw new Error(yes.reason);

    // Pass 2: repair starts fresh with full transcript + handoff and records NO_SESSION_RESUME_NOTE.
    const repair = await runBuild(repairTaskId, "task/t-acp-noload-v2", "wt-nl-2", "task/t-acp-noload", 0, later(4_000));
    expect(repair.trace).toContain("session/new");
    expect(repair.trace).not.toContain("session/load");
    expect(repair.rawTrace).toContain("Initial build transcript marker: wrote done.txt.");
    expect(repair.rawTrace).toContain("Initial build completed.");
    expect(store.notesForRun(repair.runId).some(one => one.note === NO_SESSION_RESUME_NOTE)).toBe(true);
    expect(readFileSync(join(repair.worktree, "done.txt"), "utf8")).toBe("repaired-fresh\n");
  }, 60_000);

  test("when source build has no stored ACP capabilities, repair launches cold in one spawn with transcript and handoff", async () => {
    attestAgent(writeFakeAgent("fake-acp-late-noload", "no-load-session"));
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, T0);
    const { digest } = createApprovedTask("t-acp-late");

    const first = await runBuild("t-acp-late", "task/t-acp-late", "wt-late-1", "main", 1, T0);
    // Simulate a legacy build run where capabilities were not stored yet (null):
    store.handle.prepare("DELETE FROM run_tool WHERE run = ?").run(first.runId);
    expect(runAcpCapabilities(store, first.runId)).toBeNull();

    const repairTaskId = draftRepair("t-acp-late", first.runId, digest, later(2_000));
    const repairScope = store.getScope(repairTaskId)!;
    const yes = approve(store, repairTaskId, "alex", later(3_000), repairScope.digest, password);
    if (!yes.ok) throw new Error(yes.reason);

    const repair = await runBuild(repairTaskId, "task/t-acp-late-v2", "wt-late-2", "task/t-acp-late", 0, later(4_000));
    // Repair launches straight into a single cold session/new spawn with transcript + handoff (never probes session/load).
    expect(store.getRun(repair.runId)?.parentRun).toBeNull();
    expect(repair.trace.filter(line => line === "initialize").length).toBe(1);
    expect(repair.trace).not.toContain("session/load");
    expect(repair.trace).toContain("session/new");
    expect(repair.rawTrace).toContain("Initial build transcript marker: wrote done.txt.");
    expect(repair.rawTrace).toContain("Initial build completed.");
    expect(readFileSync(join(repair.worktree, "done.txt"), "utf8")).toBe("repaired-fresh\n");
    expect(runAcpCapabilities(store, first.runId)).toBeNull();
    expect(runAcpCapabilities(store, repair.runId)).toEqual({ loadSession: false });
    expect(store.notesForRun(repair.runId).some(one => one.note === NO_SESSION_RESUME_NOTE)).toBe(true);
    // Unused import guard: recordRunAcpCapabilities is also exercised via build/fallback.
    recordRunAcpCapabilities(store, repair.runId, { loadSession: false }, later(5_000));
    expect(runAcpCapabilities(store, repair.runId)).toEqual({ loadSession: false });
  }, 60_000);
});
