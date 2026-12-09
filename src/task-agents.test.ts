/**
 * Per-task CLI agent selection (`task add --builder <provider:model> --reviewer <provider:model>`):
 * additive v209 schema, validation under the same policy/ceiling/phaseBar/auth rules as phase_config,
 * routing preference for build/repair/review without cross-provider repair conflicts, revision inheritance,
 * `task show`, and task page projection.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, readSchemaVersion, SCHEMA_VERSION, type Store } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { v206Schema, V206_SHAPE_SHA256 } from "../test/schema-history.js";
import { DatabaseSync } from "node:sqlite";
import { runOperate } from "./operate.js";
import { resolvePhaseAgent, reviewAgentName, routeOfTask } from "./agentconfig.js";
import { legOf, routeDigestOf } from "./phase-routing.js";
import { eligibleModelChangeTasks } from "./route-change.js";
import { queueBuildReview } from "./build-review.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { createDecisionServer } from "./serve.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";

const NOW = new Date("2026-12-09T12:00:00.000Z");

describe("per-task --builder and --reviewer", () => {
  let dir: string, db: string, repo: string, evidenceRoot: string, store: Store;
  let approverToken: string;

  const cli = async (argv: string[]): Promise<{ code: number; out: string; json: () => Record<string, unknown> }> => {
    store.close();
    const lines: string[] = [];
    const [command = "", ...rest] = argv;
    try {
      const code = await runOperate(command, rest, line => { lines.push(line); }, { databaseFile: db, now: NOW });
      const out = lines.join("\n");
      return { code, out, json: () => JSON.parse(out) as Record<string, unknown> };
    } finally {
      store = openStore(db);
    }
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-task-agents-")));
    db = join(dir, "orders.db");
    repo = join(dir, "repo");
    evidenceRoot = join(dir, "evidence");
    mkdirSync(repo, { recursive: true });
    mkdirSync(evidenceRoot, { recursive: true });
    store = openStore(db);
    const alex = addApprover(store, "alex", NOW);
    if (!alex.ok) throw new Error("approver");
    approverToken = alex.token;
    store.setPhaseConfig("installation", "plan", "claude", "claude-opus-4-6", "alex", NOW);
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-4-6", "alex", NOW);
    store.setPhaseConfig("installation", "repair", "claude", "claude-opus-4-6", "alex", NOW);
    store.setPhaseConfig("installation", "review", "claude", "claude-opus-4-6", "alex", NOW);
  });

  afterEach(() => {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  test("task add stores --builder and --reviewer, routing prefers them for build/repair/review, and task show prints them", async () => {
    const added = await cli([
      "task", "add", "Add checkout retry", "--id", "t-1", "--repo", repo,
      "--builder", "antigravity:gemini-4-neon-xhigh",
      "--reviewer", "codex:gpt-6.2-astra",
      "--json",
    ]);
    expect(added.code, added.out).toBe(0);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(209);

    const ref = store.lookupRef("t-1")!;
    expect(ref.builderProvider).toBe("antigravity");
    expect(ref.builderModel).toBe("gemini-4-neon-xhigh");
    expect(ref.reviewerProvider).toBe("codex");
    expect(ref.reviewerModel).toBe("gpt-6.2-astra");

    // Live route (before scope) prefers task choices without cross-provider repair conflict.
    const live = routeOfTask(store, "t-1", ref, NOW);
    expect(live?.kind).toBe("route");
    if (live?.kind === "route") {
      expect(legOf(live.route, "plan")).toMatchObject({ provider: "claude", model: "claude-opus-4-6", problem: null });
      expect(legOf(live.route, "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon-xhigh", problem: null });
      expect(legOf(live.route, "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon-xhigh", problem: null });
      expect(legOf(live.route, "review")).toMatchObject({ provider: "codex", model: "gpt-6.2-astra", problem: null });
    }

    // `task show` surfaces chosen agents even before a scope exists.
    const shownJson = await cli(["task", "show", "t-1", "--json"]);
    expect(shownJson.code).toBe(0);
    expect(shownJson.json()["chosenAgents"]).toEqual({
      builder: { provider: "antigravity", model: "gemini-4-neon-xhigh" },
      reviewer: { provider: "codex", model: "gpt-6.2-astra" },
    });
    const shownText = await cli(["task", "show", "t-1"]);
    expect(shownText.code).toBe(0);
    expect(shownText.out).toContain("antigravity");
    expect(shownText.out).toContain("gemini-4-neon-xhigh");
    expect(shownText.out).toContain("codex");
    expect(shownText.out).toContain("gpt-6.2-astra");

    // Filing a scope seals the task's chosen builder/repair/review and keeps project fencePolicy: 2.
    store.setProjectWrites(repo, "workspace", "alex", NOW);
    const scoped = await cli([
      "task", "scope", "t-1", "--goal", "Retry transient checkout errors",
      "--acceptance", "Retries succeed.|manual-review",
      "--json",
    ]);
    expect(scoped.code, scoped.out).toBe(0);
    const scope = store.getScope("t-1")!;
    expect(scope.profileState).toBe("resolved");
    expect(scope.profile).toMatchObject({
      provider: "antigravity",
      model: "gemini-4-neon-xhigh",
      fencePolicy: 2,
      writes: "workspace",
    });
    const repairModel = scope.profile!.repairModel === "inherit" ? scope.profile!.model : scope.profile!.repairModel;
    expect(repairModel).toBe("gemini-4-neon-xhigh");
    const proposedRoute = routeOfTask(store, "t-1", store.lookupRef("t-1"), NOW);
    expect(proposedRoute?.kind).toBe("route");
    if (proposedRoute?.kind === "route") {
      expect(legOf(proposedRoute.route, "build")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon-xhigh", problem: null });
      expect(legOf(proposedRoute.route, "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon-xhigh", problem: null });
      expect(legOf(proposedRoute.route, "review")).toMatchObject({ provider: "codex", model: "gpt-6.2-astra", problem: null });
    }

    // Changing global build phase_config does not mark a task with explicit --builder for build re-routing.
    store.setPhaseConfig("installation", "build", "codex", "gpt-5.4", "alex", NOW);
    const eligible = eligibleModelChangeTasks(store, "installation", NOW, { changedSlots: [{ phase: "build", tier: "routine" }] });
    expect(eligible.find(one => one.taskId === "t-1")).toBeUndefined();
  });

  test("enforces phaseBar, spec validation, organisation policy and permission ceiling at filing time", async () => {
    // Malformed / unknown specs refused.
    expect((await cli(["task", "add", "bad1", "--repo", repo, "--builder", "antigravity", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "bad2", "--repo", repo, "--builder", "nope:model-1", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "bad3", "--repo", repo, "--builder", "claude:--evil", "--json"])).code).not.toBe(0);

    // Builds-only ACP agent and gemini are refused as --reviewer (same phaseBar rule as phase_config).
    expect((await cli(["task", "add", "bad4", "--repo", repo, "--reviewer", "antigravity:gemini-4-neon-xhigh", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "bad5", "--repo", repo, "--reviewer", "gemini:gemini-2.5-pro", "--json"])).code).not.toBe(0);

    // Non-built-in backend refuses --builder / --reviewer.
    expect((await cli(["task", "add", "bad6", "--backend", "beads", "--builder", "claude:claude-sonnet-4-6", "--json"])).code).not.toBe(0);

    // OpenRouter model containing a colon (`:free`) parses on the first colon.
    const freeOr = await cli(["task", "add", "openrouter free", "--id", "t-or", "--repo", repo, "--builder", "openrouter:qwen/qwen3-coder:free", "--json"]);
    expect(freeOr.code, freeOr.out).toBe(0);
    expect(store.lookupRef("t-or")).toMatchObject({ builderProvider: "openrouter", builderModel: "qwen/qwen3-coder:free" });

    // Org policy provider allowlist stops disallowed provider.
    store.setOrgPolicy({ providers: ["claude"], models: null, tools: null, ceiling: "escalated" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-provider", "--repo", repo, "--builder", "codex:gpt-6.2-astra", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "blocked-reviewer", "--repo", repo, "--reviewer", "codex:gpt-6.2-astra", "--json"])).code).not.toBe(0);

    // Org policy model allowlist stops disallowed model.
    store.setOrgPolicy({ providers: null, models: ["claude-sonnet-*"], tools: null, ceiling: "escalated" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-model", "--repo", repo, "--builder", "claude:claude-opus-4-6", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "allowed-model", "--id", "t-ok", "--repo", repo, "--builder", "claude:claude-sonnet-4-6", "--json"])).code).toBe(0);

    // Org policy ceiling blocks full-access ACP under standard, and blocks codex under safe.
    store.setOrgPolicy({ providers: null, models: null, tools: null, ceiling: "standard" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-acp-ceiling", "--repo", repo, "--builder", "antigravity:gemini-4-neon-xhigh", "--json"])).code).not.toBe(0);
    store.setOrgPolicy({ providers: null, models: null, tools: null, ceiling: "safe" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-codex-reviewer", "--repo", repo, "--reviewer", "codex:gpt-6.2-astra", "--json"])).code).not.toBe(0);
  });

  test("automatic review uses task --reviewer even when no global review row exists, unless project review is explicitly off", async () => {
    store.clearPhaseConfig("installation", "review");
    const added = await cli(["task", "add", "Reviewed task", "--id", "t-rev", "--repo", repo, "--reviewer", "codex:gpt-6.2-astra", "--json"]);
    expect(added.code, added.out).toBe(0);
    const ref = store.lookupRef("t-rev")!;

    // resolvePhaseAgent & reviewAgentName both see the task's chosen reviewer.
    expect(resolvePhaseAgent(store, "review", repo, {}, ref)).toMatchObject({ ok: true, spec: { provider: "codex", model: "gpt-6.2-astra" } });
    expect(reviewAgentName(store, "t-rev", repo)).toBe("Codex");

    // Queueing build review succeeds when project switch is default-off (no explicit OFF row).
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    propose(store, { taskId: "t-rev", goal: "Check automatic review", acceptance: [{ id: "c1", statement: "Passes checks", how: null, evidence: ["check"] }], now: NOW });
    expect(approve(store, "t-rev", "alex", NOW, store.getScope("t-rev")!.digest, approverToken).ok).toBe(true);
    const auth1 = store.routeAuthorityFor(ref.id, "builder");
    if (!auth1?.ok) throw new Error("expected route authority");
    register(store, { name: "builder-1", host: "test", now: NOW });
    const runId = store.startRun({ taskRef: ref.id, leaseId: "l-1", runner: "builder-1", branch: "toolroll/t-rev", worktree: repo, route: auth1.stamp, now: NOW });
    store.stampRun(runId, { scopeDigest: store.getScope("t-rev")!.digest, baseRevision: "b".repeat(40) });
    storeEvidence(store, evidenceRoot, runId, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/a.ts b/a.ts\n+1\n"), "git diff", NOW, { captureStatus: "ok" });
    storeEvidence(store, evidenceRoot, runId, "check-log", "check.txt", Buffer.from("1 passed"), "npm test", NOW, { captureStatus: "ok" });
    store.recordOutcomeFacts(runId, { headRevision: "a".repeat(40) });
    store.finishRun(runId, { outcome: "built", committed: true, now: NOW });
    store.setTaskState("t-rev", "done", NOW);
    sealVerificationReceipt(store, evidenceRoot, runId, "a".repeat(40), store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, NOW);

    queueBuildReview(store, repo, runId, evidenceRoot, NOW);
    const queued = store.handle.prepare("SELECT state FROM build_review WHERE run = ?").get(runId) as { state?: string } | undefined;
    expect(queued?.state).toBe("pending");

    // Explicit `review off` for the project still wins over per-task --reviewer.
    store.setReviewSwitch(repo, false, "alex", NOW);
    const added2 = await cli(["task", "add", "Muted review task", "--id", "t-rev2", "--repo", repo, "--reviewer", "codex:gpt-6.2-astra", "--json"]);
    expect(added2.code).toBe(0);
    const ref2 = store.lookupRef("t-rev2")!;
    propose(store, { taskId: "t-rev2", goal: "Muted review", acceptance: [{ id: "c1", statement: "Passes checks", how: null, evidence: ["check"] }], now: NOW });
    expect(approve(store, "t-rev2", "alex", NOW, store.getScope("t-rev2")!.digest, approverToken).ok).toBe(true);
    const auth2 = store.routeAuthorityFor(ref2.id, "builder");
    if (!auth2?.ok) throw new Error("expected route authority");
    const runId2 = store.startRun({ taskRef: ref2.id, leaseId: "l-2", runner: "builder-1", branch: "toolroll/t-rev2", worktree: repo, route: auth2.stamp, now: NOW });
    store.stampRun(runId2, { scopeDigest: store.getScope("t-rev2")!.digest, baseRevision: "b".repeat(40) });
    storeEvidence(store, evidenceRoot, runId2, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/a.ts b/a.ts\n+2\n"), "git diff", NOW, { captureStatus: "ok" });
    storeEvidence(store, evidenceRoot, runId2, "check-log", "check.txt", Buffer.from("1 passed"), "npm test", NOW, { captureStatus: "ok" });
    store.recordOutcomeFacts(runId2, { headRevision: "c".repeat(40) });
    store.finishRun(runId2, { outcome: "built", committed: true, now: NOW });
    store.setTaskState("t-rev2", "done", NOW);
    sealVerificationReceipt(store, evidenceRoot, runId2, "c".repeat(40), store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, NOW);
    queueBuildReview(store, repo, runId2, evidenceRoot, NOW);
    const queued2 = store.handle.prepare("SELECT state FROM build_review WHERE run = ?").get(runId2);
    expect(queued2).toBeUndefined();
  });

  test("task page view surfaces chosen builder and reviewer before any run starts", async () => {
    const added = await cli([
      "task", "add", "UI display test", "--id", "t-ui", "--repo", repo,
      "--builder", "antigravity:gemini-4-neon-xhigh",
      "--reviewer", "codex:gpt-6.2-astra",
      "--json",
    ]);
    expect(added.code, added.out).toBe(0);
    const server = createDecisionServer({ store, evidenceRoot, repo, clock: () => NOW });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (addr === null || typeof addr !== "object") throw new Error("listen");
    const url = `http://127.0.0.1:${addr.port}`;
    try {
      const login = await fetch(`${url}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: approverToken }), redirect: "manual" });
      const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const res = await fetch(`${url}/t/t-ui`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("antigravity · gemini-4-neon-xhigh");
      expect(html).toContain("codex · gpt-6.2-astra");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("revisions inherit chosen builder and reviewer", async () => {
    const added = await cli([
      "task", "add", "Original", "--id", "t-orig", "--repo", repo,
      "--builder", "antigravity:gemini-4-neon-xhigh",
      "--reviewer", "codex:gpt-6.2-astra",
      "--goal", "Do original work",
      "--json",
    ]);
    expect(added.code, added.out).toBe(0);
    const ref = store.lookupRef("t-orig")!;
    const scope = store.getScope("t-orig")!;
    const approved = approve(store, "t-orig", "alex", NOW, scope.digest, approverToken);
    expect(approved.ok).toBe(true);
    const sealed = store.sealedRouteOf("t-orig");
    if (!sealed.ok) throw new Error("expected sealed route");
    register(store, { name: "builder-1", host: "test", now: NOW });
    const runId = store.startRun({ taskRef: ref.id, leaseId: "l-orig", runner: "builder-1", branch: "toolroll/t-orig", worktree: repo,
      route: { routeDigest: routeDigestOf(sealed.route), phase: "build", provider: "antigravity", model: "gemini-4-neon-xhigh", chosen: "recommended" }, now: NOW });
    store.stampRun(runId, { scopeDigest: scope.digest, baseRevision: "b".repeat(40) });
    storeEvidence(store, evidenceRoot, runId, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/a.ts b/a.ts\n+1\n"), "git diff", NOW, { captureStatus: "ok" });
    store.recordOutcomeFacts(runId, { headRevision: "e".repeat(40) });
    store.finishRun(runId, { outcome: "built", committed: true, now: NOW });
    store.setTaskState("t-orig", "done", NOW);

    const revised = await cli(["task", "revise", "t-orig", "--feedback", "Tighten edge case", "--as", "alex", "--token", approverToken, "--json"]);
    expect(revised.code, revised.out).toBe(0);
    const childId = (revised.json()["result"] as { id: string }).id;
    const childRef = store.lookupRef(childId)!;
    expect(childRef.builderProvider).toBe("antigravity");
    expect(childRef.builderModel).toBe("gemini-4-neon-xhigh");
    expect(childRef.reviewerProvider).toBe("codex");
    expect(childRef.reviewerModel).toBe("gpt-6.2-astra");
  });

  test("v206 database upgrades additively to v209 preserving existing task_ref rows and matching baseline shape", () => {
    const legacyDb = join(dir, "v206.db");
    const raw = new DatabaseSync(legacyDb);
    try {
      raw.exec(v206Schema());
      expect(schemaShape(raw)).toBe(V206_SHAPE_SHA256);
      raw.prepare("INSERT INTO schema_version (version) VALUES (206)").run();
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, '00000000-0000-4000-8000-000000000206', '0123456789abcdef0123456789abcdef', ?)").run(NOW.toISOString());
      raw.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('old-1', 'Existing task', 'queued', ?, ?)").run(NOW.toISOString(), NOW.toISOString());
      raw.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', 'old-1', ?)").run(repo);
    } finally {
      raw.close();
    }
    const upgraded = openStore(legacyDb);
    try {
      expect(readSchemaVersion(upgraded.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(upgraded.handle)).toBe(BASELINE_SHAPE_SHA256);
      const existing = upgraded.lookupRef("old-1")!;
      expect(existing.repo).toBe(repo);
      expect(existing.builderProvider).toBeNull();
      expect(existing.builderModel).toBeNull();
      expect(existing.reviewerProvider).toBeNull();
      expect(existing.reviewerModel).toBeNull();
    } finally {
      upgraded.close();
    }
  });
});
