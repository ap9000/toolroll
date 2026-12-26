/**
 * Per-task CLI agent selection (`task add --builder <provider:model> --reviewer <provider:model>`):
 * additive v209 schema, restriction to project-allowed phase/tier/alternate/fallback candidates,
 * paid per-task builder refusal, "Your pick" approval summary (`chosen: "override"`),
 * normal repair routing, write-once immutability, stale sign-in pause clearing after reroute,
 * idempotent replay receipts, legacy unsealed review precedence, revision inheritance, and UI display.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRunModelReported, openStore, readSchemaVersion, SCHEMA_VERSION, type Store } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { v206Schema, V206_SHAPE_SHA256 } from "../test/schema-history.js";
import { DatabaseSync } from "node:sqlite";
import { runOperate } from "./operate.js";
import { stepCardsOf } from "./engine-reads.js";
import { resolvePhaseAgent, reviewAgentName, routeOfTask } from "./agentconfig.js";
import { legOf, routeDigestOf } from "./phase-routing.js";
import { eligibleModelChangeTasks } from "./route-change.js";
import { queueBuildReview } from "./build-review.js";
import { storeEvidence } from "./evidence.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { createDecisionServer } from "./serve.js";
import { register } from "./runner.js";
import { addApprover, approve, profileDigestOf, propose } from "./scope.js";
import { approvalSummaryFor } from "./approval-summary.js";
import { chainCustodyProblem, chainSealProblem, setFallbackChain, setPaidGrant } from "./fallback.js";
import { authWaitOf, pauseForAuth, signInGate } from "./provider-auth.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { setAuthMode } from "./keys.js";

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
    store.setPhaseTierConfig("installation", "build", "strong", "claude", "claude-opus-4-6", "alex", NOW);
    store.setPhaseTierAlternate(repo, "build", "routine", "antigravity", "gemini-4-neon-xhigh", "alex", NOW);
    store.setPhaseConfig("installation", "review", "claude", "claude-opus-4-6", "alex", NOW);
    store.setPhaseTierConfig(repo, "review", "strong", "codex", "gpt-6.2-astra", "alex", NOW);
  });

  afterEach(() => {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  test("task add stores allowed --builder and --reviewer as explicit picks shown under Your pick, and task show prints them", async () => {
    // Write-once: Store exposes no setter that overwrites or clears task agent preferences after filing.
    expect("setTaskAgents" in store).toBe(false);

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

    // Live route records explicit picks as chosen: "override" while keeping the project's true recommendation.
    const live = routeOfTask(store, "t-1", ref, NOW);
    expect(live?.kind).toBe("route");
    if (live?.kind === "route") {
      expect(legOf(live.route, "plan")).toMatchObject({ provider: "claude", model: "claude-opus-4-6", problem: null });
      expect(legOf(live.route, "build")).toMatchObject({
        provider: "antigravity", model: "gemini-4-neon-xhigh", chosen: "override",
        recommended: { provider: "claude", model: "claude-sonnet-4-6", tier: "routine" },
        problem: null,
      });
      // Repair row is unset -> inherits builder normally.
      expect(legOf(live.route, "repair")).toMatchObject({ provider: "antigravity", model: "gemini-4-neon-xhigh", problem: null });
      expect(legOf(live.route, "review")).toMatchObject({
        provider: "codex", model: "gpt-6.2-astra", chosen: "override",
        recommended: { provider: "claude", model: "claude-opus-4-6", tier: "routine" },
        problem: null,
      });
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

    // Filing a scope seals the task's chosen builder/review, uses the platform’s access terms, and surfaces them under "Your pick".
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
      ...(process.platform === "win32" ? { fencePolicy: 2, writes: "workspace" } : {
        fencePolicy: 3, writes: "anywhere", network: { version: 1, mode: "open", hosts: [], loopback: "any" },
      }),
    });
    const summary = approvalSummaryFor(store, "t-1", NOW)!;
    const yourPick = summary.differs.find(row => row.label === "Your pick");
    expect(yourPick).toBeDefined();
    expect(yourPick?.words).toContain("builder");
    expect(yourPick?.words).toContain("reviewer");

    // Changing global build phase_config does not mark a task with explicit --builder for build re-routing.
    store.setPhaseConfig("installation", "build", "codex", "gpt-5.4", "alex", NOW);
    const eligible = eligibleModelChangeTasks(store, "installation", NOW, { changedSlots: [{ phase: "build", tier: "routine" }] });
    expect(eligible.find(one => one.taskId === "t-1")).toBeUndefined();
  });

  test("task show compares only the run's own request and provider report", async () => {
    store.setPhaseConfig(repo, "build", "claude", "sonnet", "operator", NOW, "high");
    const id = "t-model";
    const added = await cli(["task", "add", "Check totals", "--id", id, "--repo", repo, "--goal", "Check totals", "--json"]);
    expect(added.code, added.out).toBe(0);
    const scope = store.getScope(id)!;
    const reviewer = store.listApprovers()[0]!;
    expect(approve(store, id, reviewer.name, NOW, scope.digest, approverToken).ok).toBe(true);
    const taskRef = store.lookupRef(id)!.id;
    const auth = store.routeAuthorityFor(taskRef, "builder");
    if (!auth?.ok) throw Error("missing builder");
    register(store, { name: "builder-1", host: "test", now: NOW });
    const run = store.startRun({ taskRef, leaseId: "model", runner: "builder-1", branch: "toolroll/t-model", worktree: repo, route: auth.stamp, now: NOW });
    store.finishRun(run, { outcome: "built", now: NOW });
    const change = async () => {
      const result = await cli(["task", "show", id, "--json"]);
      expect(result.code, result.out).toBe(0);
      return (result.json()["runs"] as { modelChange?: { line: string } }[])[0]!.modelChange;
    };
    expect(await change()).toBeUndefined();
    recordRunModelReported(store, run, "sonnet", false);
    expect(await change()).toBeUndefined();
    const usage = (data: unknown) => store.handle.prepare("UPDATE run SET usage_json = ? WHERE id = ?").run(JSON.stringify(data), run);
    usage({ effort: "low" });
    expect(await change()).toMatchObject({ requestedEffort: "high", reportedEffort: "low" });
    usage({ effort: "low", reasoning_effort: "high" });
    expect(await change()).toBeUndefined();
    usage({ reasoning_tokens: 400 });
    store.setPhaseConfig(repo, "build", "claude", "opus", "operator", NOW, "low");
    // The full name of the model asked for is no difference.
    recordRunModelReported(store, run, "claude-sonnet-4-6", false);
    expect(await change()).toBeUndefined();
    recordRunModelReported(store, run, "claude-haiku-5-5", false);
    const model = await change();
    expect(model).toMatchObject({ requestedModel: "sonnet", requestedEffort: "high", reportedModel: "claude-haiku-5-5", reason: "recommended" });
    expect(model).not.toHaveProperty("reportedEffort");
    const steps = stepCardsOf({ store, family: store.taskFamilyOf(id, null, true)!, now: NOW, evidenceRoot,
      access: { principal: "operator", repos: null, includeUnplaced: true } });
    expect(steps.cards?.find(card => card.key === "build")?.agent?.modelChange).toBe(model!.line);
    store.handle.prepare("UPDATE run_route SET route_digest = 'old' WHERE run = ?").run(run);
    expect(await change()).not.toHaveProperty("requestedEffort");
    store.stampRun(run, { profileDigest: profileDigestOf(store.getScope(id)!.approvedProfile!) });
    expect(await change()).toMatchObject({ requestedEffort: "high" });
    store.handle.prepare("UPDATE run_route SET route_digest = ?, chosen = 'fallback', model = 'opus' WHERE run = ?").run(auth.stamp.routeDigest, run);
    store.handle.prepare("UPDATE run SET model = 'opus' WHERE id = ?").run(run);
    recordRunModelReported(store, run, "opus", false);
    expect(await change()).toMatchObject({ requestedModel: "sonnet", reportedModel: "opus", reason: "approved fallback" });
  });

  test("repair follows the project's normal repair choice rather than forcing routine tier or hiding cross-provider mismatch", async () => {
    store.setPhaseConfig("installation", "repair", "claude", "claude-sonnet-4-6", "alex", NOW);
    store.setPhaseTierConfig("installation", "repair", "strong", "claude", "claude-opus-4-6", "alex", NOW);

    // Same-provider strong --builder with strict quality demands strong repair tier (not forced routine).
    const sameProvider = await cli([
      "task", "add", "Strict claude task", "--id", "t-strong-rep", "--repo", repo,
      "--builder", "claude:claude-opus-4-6", "--json",
    ]);
    expect(sameProvider.code, sameProvider.out).toBe(0);
    store.saveScope(
      {
        taskId: "t-strong-rep", goal: "Strict fix", outOfScope: null, touches: [], budgetMicrousd: null,
        acceptance: [{ id: "c1", statement: "Looks right", how: null, evidence: ["manual-review"] }],
        proposedAt: NOW.toISOString(), digest: "d", approvedAt: null, approvedBy: null, approvedDigest: null,
      },
      {},
      { qualityMode: "strict" },
    );
    const strongRoute = routeOfTask(store, "t-strong-rep", store.lookupRef("t-strong-rep"), NOW);
    expect(strongRoute?.kind).toBe("route");
    if (strongRoute?.kind === "route") {
      expect(legOf(strongRoute.route, "repair")).toMatchObject({
        provider: "claude", model: "claude-opus-4-6", tier: "strong", problem: null,
      });
    }

    // Cross-provider --builder against an explicit claude repair row flags the normal cross-provider mismatch.
    const crossProvider = await cli([
      "task", "add", "Cross provider build", "--id", "t-cross-rep", "--repo", repo,
      "--builder", "antigravity:gemini-4-neon-xhigh", "--json",
    ]);
    expect(crossProvider.code, crossProvider.out).toBe(0);
    const crossRoute = routeOfTask(store, "t-cross-rep", store.lookupRef("t-cross-rep"), NOW);
    expect(crossRoute?.kind).toBe("route");
    if (crossRoute?.kind === "route") {
      expect(legOf(crossRoute.route, "repair").problem).toMatch(/cross-provider repair does not exist/);
    }
  });

  test("rejects unconfigured and paid per-task builders at filing, seal and spawn, including billing drift", async () => {
    // Unconfigured builder and reviewer are refused at filing with a plain message.
    const uncfgBuild = await cli(["task", "add", "uncfg-b", "--repo", repo, "--builder", "codex:gpt-5.4", "--json"]);
    expect(uncfgBuild.code).not.toBe(0);
    expect(uncfgBuild.out).toMatch(/not in this project's configured build agents/);
    const uncfgReview = await cli(["task", "add", "uncfg-r", "--repo", repo, "--reviewer", "claude:claude-sonnet-4-6", "--json"]);
    expect(uncfgReview.code).not.toBe(0);
    expect(uncfgReview.out).toMatch(/not in this project's configured review agents/);

    // Paid fallback entry (OpenRouter) is refused at filing until paid fallback is allowed.
    expect(setFallbackChain(store, repo, [{ provider: "openrouter", model: "qwen/qwen3-coder:free", authMode: "api-key" }], "alex", NOW).ok).toBe(true);
    const deniedPaid = await cli(["task", "add", "paid-denied", "--id", "t-paid-no", "--repo", repo, "--builder", "openrouter:qwen/qwen3-coder:free", "--json"]);
    expect(deniedPaid.code).not.toBe(0);
    expect(deniedPaid.out).toMatch(/--allow-paid/);

    // A paid grant authorizes project fallback routing, never an explicit task builder.
    expect(setPaidGrant(store, repo, true, "alex", NOW).ok).toBe(true);
    const allowedPaid = await cli(["task", "add", "paid-allowed", "--id", "t-or", "--repo", repo, "--builder", "openrouter:qwen/qwen3-coder:free", "--goal", "Use openrouter", "--json"]);
    expect(allowedPaid.code).not.toBe(0);
    expect(allowedPaid.out).toContain("--builder cannot bill per use");
    expect(store.lookupRef("t-or")).toBeNull();

    // File and personally approve a plan-billed builder whose sole fallback deduplicates to no chain.
    setAuthMode("codex", "subscription");
    expect(setFallbackChain(store, repo, [{ provider: "codex", model: "gpt-5.4", authMode: "subscription" }], "alex", NOW).ok).toBe(true);
    const planFiled = await cli(["task", "add", "Plan builder", "--id", "t-drift", "--repo", repo, "--builder", "codex:gpt-5.4", "--goal", "Build on plan", "--json"]);
    expect(planFiled.code, planFiled.out).toBe(0);
    const scope = store.getScope("t-drift")!;
    expect(scope.proposedChainJson ?? null).toBeNull();
    expect(chainSealProblem(store, scope, { kind: "mode" })).toBeNull();
    expect(approve(store, "t-drift", "alex", NOW, scope.digest, approverToken).ok).toBe(true);
    const ref = store.lookupRef("t-drift")!;
    const auth = store.routeAuthorityFor(ref.id, "builder");
    if (!auth?.ok) throw new Error("expected route authority");
    register(store, { name: "builder-1", host: "test", now: NOW });
    const runId = store.startRun({ taskRef: ref.id, leaseId: "l-drift", runner: "builder-1", branch: "toolroll/t-drift", worktree: repo, route: auth.stamp, now: NOW });
    expect(chainCustodyProblem(store, runId)).toBeNull();

    setAuthMode("codex", "api-key");
    expect(setFallbackChain(store, repo, [{ provider: "codex", model: "gpt-5.4", authMode: "api-key" }], "alex", NOW).ok).toBe(true);
    expect(setPaidGrant(store, repo, true, "alex", NOW).ok).toBe(true);
    for (const basis of [undefined, { kind: "chat" }, { kind: "mode" }]) {
      expect(chainSealProblem(store, scope, basis)).toContain("--builder cannot bill per use");
    }
    // The original person's password approval cannot authorize billing that changed later.
    expect(chainCustodyProblem(store, runId)).toContain("--builder cannot bill per use");
    propose(store, { taskId: "t-drift", goal: "Refile after billing drift", now: NOW });
    expect(store.getScope("t-drift")?.profileState).toBe("unresolved");
    expect(store.getScope("t-drift")?.unresolvedReason).toContain("--builder cannot bill per use");

    // Plan-only fallback entry cannot spend when live auth mode is api-key.
    expect(setFallbackChain(store, repo, [{ provider: "codex", model: "gpt-5.4", authMode: "subscription" }], "alex", NOW).ok).toBe(true);
    setAuthMode("codex", "api-key");
    const planMismatch = await cli(["task", "add", "plan-mismatch", "--repo", repo, "--builder", "codex:gpt-5.4", "--json"]);
    expect(planMismatch.code).not.toBe(0);
    expect(planMismatch.out).toMatch(/plan fallback/);
    setAuthMode("codex", "subscription");
    const planOk = await cli(["task", "add", "plan-ok", "--id", "t-plan-fb", "--repo", repo, "--builder", "codex:gpt-5.4", "--json"]);
    expect(planOk.code, planOk.out).toBe(0);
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

    // Org policy provider allowlist stops disallowed provider even when configured.
    store.setOrgPolicy({ providers: ["claude"], models: null, tools: null, ceiling: "escalated" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-provider", "--repo", repo, "--builder", "antigravity:gemini-4-neon-xhigh", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "blocked-reviewer", "--repo", repo, "--reviewer", "codex:gpt-6.2-astra", "--json"])).code).not.toBe(0);

    // Org policy model allowlist stops disallowed model even when configured.
    store.setOrgPolicy({ providers: null, models: ["claude-sonnet-*"], tools: null, ceiling: "escalated" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-model", "--repo", repo, "--builder", "claude:claude-opus-4-6", "--json"])).code).not.toBe(0);
    expect((await cli(["task", "add", "allowed-model", "--id", "t-ok", "--repo", repo, "--builder", "claude:claude-sonnet-4-6", "--json"])).code).toBe(0);

    // Org policy ceiling blocks full-access ACP under standard, and blocks codex under safe.
    store.setOrgPolicy({ providers: null, models: null, tools: null, ceiling: "standard" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-acp-ceiling", "--repo", repo, "--builder", "antigravity:gemini-4-neon-xhigh", "--json"])).code).not.toBe(0);
    store.setOrgPolicy({ providers: null, models: null, tools: null, ceiling: "safe" }, "alex", NOW);
    expect((await cli(["task", "add", "blocked-codex-reviewer", "--repo", repo, "--reviewer", "codex:gpt-6.2-astra", "--json"])).code).not.toBe(0);
  });

  test("stale sign-in pause clears after an approved reroute away from the task's original --builder provider", async () => {
    store.setPhaseTierAlternate(repo, "build", "routine", "codex", "gpt-5.4", "alex", NOW);
    // Keep review on claude so no active leg uses codex after the build is rerouted to claude.
    store.setPhaseTierConfig(repo, "review", "strong", "claude", "claude-opus-4-6", "alex", NOW);
    const added = await cli([
      "task", "add", "Reroute past sign-in pause", "--id", "t-reroute", "--repo", repo,
      "--builder", "codex:gpt-5.4", "--goal", "Build something", "--json",
    ]);
    expect(added.code, added.out).toBe(0);
    const ref = store.lookupRef("t-reroute")!;

    // Open a sign-in pause on codex and bind the task's auth_wait_pause to it.
    pauseForAuth(store, { provider: "codex", authMode: "subscription", taskRef: ref.id, runId: 1, now: NOW });
    signInGate(store, ["codex"], NOW, ref.id);
    expect(authWaitOf(store, ref.id)?.provider).toBe("codex");

    // Approver overrides build to claude, refiles, and approves -> codex pause must not stick to this task!
    const edited = store.editTaskRoute(ref.id, {
      by: "alex",
      authenticate: () => ({ ok: true }),
      override: { phase: "build", provider: "claude", model: "claude-sonnet-4-6" },
    }, NOW);
    expect(edited.ok).toBe(true);
    expect(approve(store, "t-reroute", "alex", NOW, store.getScope("t-reroute")!.digest, approverToken).ok).toBe(true);
    register(store, { name: "builder-1", host: "test", repos: [repo], now: NOW });

    expect(authWaitOf(store, ref.id)).toBeNull();
    const diag = diagnoseTaskDispatch(store, "t-reroute", NOW);
    expect(diag?.code).not.toBe("signed-out");
  });

  test("idempotent task add replay receipt reports stored agent choices, and legacy review ignores build pin", async () => {
    // Idempotent replay with different flags still reports the stored choices from the original filing.
    const first = await cli([
      "task", "add", "Idempotent filing", "--id", "t-idem", "--repo", repo, "--key", "idem-key-1",
      "--builder", "antigravity:gemini-4-neon-xhigh", "--reviewer", "codex:gpt-6.2-astra", "--json",
    ]);
    expect(first.code, first.out).toBe(0);
    expect(first.json()["builder"]).toEqual({ provider: "antigravity", model: "gemini-4-neon-xhigh" });
    expect(first.json()["reviewer"]).toEqual({ provider: "codex", model: "gpt-6.2-astra" });

    const replay = await cli([
      "task", "add", "Idempotent filing", "--id", "t-idem", "--repo", repo, "--key", "idem-key-1",
      "--builder", "claude:claude-sonnet-4-6", "--json",
    ]);
    expect(replay.code, replay.out).toBe(0);
    expect(replay.json()["builder"]).toEqual({ provider: "antigravity", model: "gemini-4-neon-xhigh" });
    expect(replay.json()["reviewer"]).toEqual({ provider: "codex", model: "gpt-6.2-astra" });

    // Legacy unsealed review: a build pin on task_ref must not shadow the task's --reviewer choice.
    const ref = store.lookupRef("t-idem")!;
    store.pinTaskAgent(ref.id, "claude", "claude-sonnet-4-6");
    expect(reviewAgentName(store, "t-idem", repo)).toBe("Codex");
  });

  test("automatic review uses task --reviewer when configured via inherited plan or review tier, unless project review is off", async () => {
    store.clearPhaseConfig("installation", "review");
    store.setPhaseTierConfig(repo, "review", "strong", "codex", "gpt-6.2-astra", "alex", NOW);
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
      route: { routeDigest: routeDigestOf(sealed.route), phase: "build", provider: "antigravity", model: "gemini-4-neon-xhigh", chosen: "override" }, now: NOW });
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
