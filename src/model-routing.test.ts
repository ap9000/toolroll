import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";
import { initRepo } from "../test/git-identity.js";
import { run as exec } from "./exec.js";
import {
  classifyTaskBucket,
  DEFAULT_HEADROOM_FLOOR_PERCENT,
  modelForBucket,
  quotaRoutingReasonForRoute,
  readProviderHeadroom,
  routeModel,
  routeWorkerModel,
  stepDownBucket,
} from "./model-routing.js";
import { EXIT, runOperate } from "./operate.js";
import type { PhaseRoute } from "./phase-routing.js";
import { register } from "./runner.js";
import { addApprover, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";

const T0 = new Date("2026-12-01T12:00:00Z");

describe("4-Bucket Quota-Aware Model Routing", () => {
  test("classifies tasks deterministically into low, medium, high, and premium buckets", () => {
    expect(classifyTaskBucket("memory-extract")).toBe("low");
    expect(classifyTaskBucket("title-summary")).toBe("low");
    expect(classifyTaskBucket("triage")).toBe("low");
    expect(classifyTaskBucket("single-file-check")).toBe("low");

    expect(classifyTaskBucket("single-file-edit")).toBe("medium");
    expect(classifyTaskBucket("targeted-test")).toBe("medium");
    expect(classifyTaskBucket("simple-fix")).toBe("medium");

    expect(classifyTaskBucket("multi-file-build")).toBe("high");
    expect(classifyTaskBucket("refactor")).toBe("high");
    expect(classifyTaskBucket("review")).toBe("high");

    expect(classifyTaskBucket("lead-architecture")).toBe("premium");
    expect(classifyTaskBucket("lead-planning")).toBe("premium");
    expect(classifyTaskBucket("deep-build")).toBe("premium");
  });

  test("maps buckets to exact provider-family models across Claude, Codex, Gemini, and OpenRouter", () => {
    expect(modelForBucket("claude", "low")).toBe("claude-haiku-4-5");
    expect(modelForBucket("claude", "medium")).toBe("claude-sonnet-4-6");
    expect(modelForBucket("claude", "high")).toBe("claude-sonnet-4-6");
    expect(modelForBucket("claude", "premium")).toBe("claude-opus-4-6");

    expect(modelForBucket("codex", "low")).toBe("gpt-5.4-mini");
    expect(modelForBucket("codex", "medium")).toBe("gpt-5.4");
    expect(modelForBucket("codex", "high")).toBe("gpt-5.4");
    expect(modelForBucket("codex", "premium")).toBe("gpt-5.4");

    expect(modelForBucket("gemini", "low")).toBe("gemini-2.5-flash");
    expect(modelForBucket("gemini", "medium")).toBe("gemini-2.5-pro");
    expect(modelForBucket("gemini", "high")).toBe("gemini-2.5-pro");
    expect(modelForBucket("gemini", "premium")).toBe("gemini-2.5-pro");

    expect(modelForBucket("openrouter-api", "low", "anthropic/claude-opus-4-6")).toBe("anthropic/claude-haiku-4-5");
  });

  test("steps non-Lead workers down one bucket when remaining quota falls below 20% floor", () => {
    expect(stepDownBucket("premium")).toBe("high");
    expect(stepDownBucket("high")).toBe("medium");
    expect(stepDownBucket("medium")).toBe("low");
    expect(stepDownBucket("low")).toBe("low");

    // Healthy headroom (50% remaining): no step-down
    const healthy = routeModel({
      taskKind: "simple-fix",
      provider: "claude",
      headroom: { provider: "claude", remainingPercent: 50, bindingWindow: "5-hour" },
    });
    expect(healthy.bucket).toBe("medium");
    expect(healthy.model).toBe("claude-sonnet-4-6");
    expect(healthy.steppedDown).toBe(false);

    // Below 20% headroom (14% remaining): medium -> low (claude-haiku-4-5)
    const steppedMedium = routeModel({
      taskKind: "simple-fix",
      provider: "claude",
      headroom: { provider: "claude", remainingPercent: 14, bindingWindow: "5-hour" },
    });
    expect(steppedMedium.requestedBucket).toBe("medium");
    expect(steppedMedium.bucket).toBe("low");
    expect(steppedMedium.model).toBe("claude-haiku-4-5");
    expect(steppedMedium.steppedDown).toBe(true);
    expect(steppedMedium.routingReason).toContain("Stepped down from medium to low");
    expect(steppedMedium.routingReason).toContain("14%");
    expect(steppedMedium.routingReason).toContain(`${DEFAULT_HEADROOM_FLOOR_PERCENT}%`);

    // Below 20% headroom on Codex: medium -> low (gpt-5.4-mini)
    const steppedCodex = routeModel({
      taskKind: "single-file-edit",
      provider: "codex",
      headroom: { provider: "codex", remainingPercent: 10, bindingWindow: "weekly" },
    });
    expect(steppedCodex.bucket).toBe("low");
    expect(steppedCodex.model).toBe("gpt-5.4-mini");
    expect(steppedCodex.steppedDown).toBe(true);

    // Below 20% headroom: high -> medium
    const steppedHigh = routeModel({
      taskKind: "refactor",
      provider: "claude",
      headroom: { provider: "claude", remainingPercent: 12, bindingWindow: "5-hour" },
    });
    expect(steppedHigh.requestedBucket).toBe("high");
    expect(steppedHigh.bucket).toBe("medium");
    expect(steppedHigh.steppedDown).toBe(true);

    // Below 20% headroom: premium deep-build worker -> high (claude-sonnet-4-6)
    const steppedDeep = routeModel({
      taskKind: "deep-build",
      provider: "claude",
      isLead: false,
      headroom: { provider: "claude", remainingPercent: 9, bindingWindow: "5-hour" },
    });
    expect(steppedDeep.requestedBucket).toBe("premium");
    expect(steppedDeep.bucket).toBe("high");
    expect(steppedDeep.model).toBe("claude-sonnet-4-6");
    expect(steppedDeep.steppedDown).toBe(true);
  });

  test("protects flagship Lead from headroom step-down and always honors explicit user overrides", () => {
    // Flagship Lead is NEVER stepped down
    const lead = routeModel({
      taskKind: "lead-architecture",
      provider: "claude",
      isLead: true,
      headroom: { provider: "claude", remainingPercent: 8, bindingWindow: "5-hour" },
    });
    expect(lead.bucket).toBe("premium");
    expect(lead.model).toBe("claude-opus-4-6");
    expect(lead.steppedDown).toBe(false);
    expect(lead.routingReason).toContain("Protected Lead");

    // Explicit user model selection ALWAYS wins even when quota is low
    const explicit = routeModel({
      taskKind: "simple-fix",
      provider: "claude",
      explicitModel: "claude-opus-4-6",
      headroom: { provider: "claude", remainingPercent: 5, bindingWindow: "5-hour" },
    });
    expect(explicit.model).toBe("claude-opus-4-6");
    expect(explicit.explicitOverride).toBe(true);
    expect(explicit.steppedDown).toBe(false);
    expect(explicit.routingReason).toContain("Kept your selected model");
  });

  describe("Store headroom integration & PlanSheet routingReason", () => {
    let dir: string;
    let store: Store;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "toolroll-routing-"));
      store = openStore(join(dir, "toolroll.db"));
    });

    afterEach(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    test("reads live provider_limit headroom from Store and steps non-Lead workers down below 20%", () => {
      store.recordProviderLimits(
        {
          provider: "claude",
          plan: "max",
          windows: [
            {
              window: "five_hour",
              usedPercent: 86,
              windowMinutes: 300,
              resetsAt: new Date(T0.getTime() + 2 * 3_600_000).toISOString(),
              reached: false,
            },
          ],
        },
        T0,
      );

      const reading = readProviderHeadroom(store, "claude", T0);
      expect(reading.remainingPercent).toBe(14);
      expect(reading.bindingWindow).toBe("5-hour");

      const workerDecision = routeWorkerModel(store, {
        taskKind: "simple-fix",
        provider: "claude",
        now: T0,
      });
      expect(workerDecision.steppedDown).toBe(true);
      expect(workerDecision.bucket).toBe("low");
      expect(workerDecision.model).toBe("claude-haiku-4-5");

      // Once window resets, remaining headroom returns to 100% and no step-down occurs
      const afterReset = new Date(T0.getTime() + 3 * 3_600_000);
      const resetDecision = routeWorkerModel(store, {
        taskKind: "simple-fix",
        provider: "claude",
        now: afterReset,
      });
      expect(resetDecision.steppedDown).toBe(false);
      expect(resetDecision.bucket).toBe("medium");
      expect(resetDecision.model).toBe("claude-sonnet-4-6");
    });

    test("Gemini routes use its own windows without borrowing Antigravity partner quotas", () => {
      const window = (name: string, usedPercent: number) => ({ window: name, usedPercent, windowMinutes: 300, resetsAt: null, reached: usedPercent >= 100 });
      store.recordProviderLimits({ provider: "gemini", plan: null, windows: [window("five_hour_partner", 100), window("seven_day_partner", 100)] }, T0);
      expect(readProviderHeadroom(store, "gemini", T0).remainingPercent).toBeNull();
      expect(readProviderHeadroom(store, "claude", T0).remainingPercent).toBeNull();
      expect(readProviderHeadroom(store, "codex", T0).remainingPercent).toBeNull();
      store.recordProviderLimits({ provider: "gemini", plan: null, windows: [window("five_hour", 100), window("seven_day", 20), window("seven_day_partner", 100)] }, T0);
      expect(readProviderHeadroom(store, "gemini", T0).remainingPercent).toBe(0);
      expect(routeWorkerModel(store, { taskKind: "simple-fix", provider: "gemini", now: T0 }).steppedDown).toBe(true);
    });

    test("produces plain-English routingReason for PlanSheet folded Details unless user overrode the build leg", () => {
      store.recordProviderLimits(
        {
          provider: "claude",
          plan: "max",
          windows: [
            {
              window: "five_hour",
              usedPercent: 88,
              windowMinutes: 300,
              resetsAt: new Date(T0.getTime() + 3_600_000).toISOString(),
              reached: false,
            },
          ],
        },
        T0,
      );

      const makeRoute = (chosen: "recommended" | "override"): PhaseRoute =>
        ({
          version: 2,
          risk: "routine",
          qualityMode: "default",
          posture: "economical",
          size: { size: "small", risky: false, source: "heuristic", reason: "short" },
          legs: [
            {
              phase: "build",
              provider: "claude",
              model: "claude-sonnet-4-6",
              tier: "routine",
              chosen,
              problem: null,
              reasons: [],
            },
          ],
        }) as unknown as PhaseRoute;

      const reason = quotaRoutingReasonForRoute(store, makeRoute("recommended"), T0);
      expect(reason).not.toBeNull();
      expect(reason).toContain("Stepped down from medium to low");
      expect(reason).toContain("12%");

      // Explicit override yields null (never stepped down)
      expect(quotaRoutingReasonForRoute(store, makeRoute("override"), T0)).toBeNull();
    });

    test("sealed: true never steps down under low headroom, and readProviderHeadroom reads antigravity separately from gemini", () => {
      const sealed = routeModel({
        taskKind: "review",
        provider: "claude",
        fallbackModel: "claude-opus-5-5",
        sealed: true,
        headroom: { provider: "claude", remainingPercent: 5, bindingWindow: "5-hour" },
      });
      expect(sealed.steppedDown).toBe(false);
      expect(sealed.model).toBe("claude-opus-5-5");

      store.recordProviderLimits(
        {
          provider: "antigravity",
          plan: null,
          windows: [{ window: "five_hour", usedPercent: 90, windowMinutes: 300, resetsAt: new Date(T0.getTime() + 3_600_000).toISOString(), reached: false }],
        },
        T0,
      );
      expect(readProviderHeadroom(store, "antigravity", T0).remainingPercent).toBe(10);
      expect(readProviderHeadroom(store, "gemini", T0).remainingPercent).toBeNull();
    });

    test("a sealed/filed plan leg dispatched by tick survives low headroom without stepping down or being skipped", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-sealed-plan-")));
      try {
        const repo = join(root, "repo");
        const pool = join(root, "pool");
        const db = join(root, "orders.db");
        const git = (args: string[]) => exec("git", args, { cwd: repo });
        await initRepo(git, repo);
        writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
        await git(["add", "."]);
        await git(["commit", "-qm", "init"]);

        const s = allowWhereUnfenced(openStore(db));
        try {
          const alex = addApprover(s, "alex", T0);
          if (!alex.ok) throw new Error("approver");
          s.setPhaseConfig("installation", "plan", "claude", "claude-opus-5-5", "alex", T0);
          s.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", T0);
          s.setPhaseConfig("installation", "review", "codex", "gpt-5.4", "alex", T0);
          register(s, { name: "runner-1", host: "test", capacity: 2, repos: [repo], now: T0, newToken: () => "tok-1" });
          // Push claude below the 20% headroom floor (5% remaining).
          s.recordProviderLimits(
            {
              provider: "claude",
              plan: "max",
              windows: [{ window: "five_hour", usedPercent: 95, windowMinutes: 300, resetsAt: new Date(T0.getTime() + 3_600_000).toISOString(), reached: false }],
            },
            T0,
          );
          s.createTask({ id: "t-plan-low", title: "Plan under low headroom" }, T0);
          const ref = s.lookupRef("t-plan-low")!;
          s.placeTask(ref.id, repo);
          propose(s, {
            taskId: "t-plan-low",
            goal: "Draft plan under low headroom",
            touches: ["app.ts"],
            acceptance: [{ id: "c1", statement: "app exports v", how: null, evidence: ["check"] }],
            now: T0,
          });
          expect(s.requestPlan(ref.id, T0)).toEqual({ ok: true });
        } finally {
          s.close();
        }

        const seenArgs: string[][] = [];
        const lines: string[] = [];
        const code = await runOperate(
          "tick",
          ["--runner", "runner-1", "--token", "tok-1", "--repo", repo, "--pool", pool, "--max", "1", "--json"],
          line => lines.push(line),
          {
            databaseFile: db,
            now: T0,
            agentRunner: async (_file, args, options) => {
              seenArgs.push([...args]);
              const prompt = args[args.indexOf("-p") + 1] ?? "";
              const planFile = /STANDING-ORDERS-PLAN-[0-9a-f]{16}\.json/.exec(prompt)?.[0];
              const planPayload = {
                version: 1,
                goal: "Draft plan under low headroom",
                outOfScope: null,
                touches: ["app.ts"],
                acceptance: [{ id: "c1", statement: "app exports v", evidence: ["check"], how: null }],
                plan: [
                  "## Approach",
                  "Update app.ts directly.",
                  "## Milestones",
                  "1. Update app.ts.",
                  "## Dependencies",
                  "- None found.",
                  "## Risks",
                  "- None found.",
                  "## Proof",
                  "- c1 — check verifies app exports v.",
                ].join("\n"),
                amendment: null,
              };
              if (planFile && options?.cwd) {
                writeFileSync(join(options.cwd, planFile), JSON.stringify(planPayload));
              }
              return { code: 0, stdout: JSON.stringify({ result: "Plan ready.", structured_output: planPayload, session_id: "plan-1" }), stderr: "", timedOut: false, notFound: false };
            },
          },
        );
        const body = JSON.parse(lines.join("\n")) as { dispatched: { id: string; outcome: string; reason?: string; detail?: string }[] };
        expect(code, lines.join("\n")).toBe(EXIT.ok);
        expect(body.dispatched.find(one => one.id === "t-plan-low")?.reason).not.toBe("agent-config");
        expect(seenArgs).toHaveLength(1);
        const modelFlag = seenArgs[0]!.indexOf("--model");
        expect(seenArgs[0]![modelFlag + 1]).toBe("claude-opus-5-5");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
