import { describe, expect, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  autoSelectFirstRunDefault,
  browserFirstRunAgentsFromCache,
  buildReadinessSummary,
  cachedReadinessFixes,
  firstRunAgentDecision,
  LEAD_NEEDS_NOTE,
  detectFirstRunAgents,
  enrichFirstRunPath,
  FIRST_RUN_TIER1_IDS,
  formatFirstRunAgentsTable,
  type FirstRunProbe,
} from "./first-run-detect.js";
import { FIRST_TASK_AGENT_FACT } from "./model-choices.js";
import { bannedWordsIn, firstHourWordsIn } from "./plain-words.js";
import { openStore } from "./store.js";

const OK_EXEC = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };

describe("enrichFirstRunPath", () => {
  test("appends Homebrew, /usr/local/bin, ~/.local/bin, ~/.grok/bin, and latest nvm node bin without duplicates", () => {
    const home = "/Users/sam";
    const enriched = enrichFirstRunPath(
      { PATH: "/usr/bin:/usr/local/bin:relative/dir", NVM_BIN: "/Users/sam/.nvm/versions/node/v22.14.0/bin" },
      home,
      dir => (dir === `${home}/.nvm/versions/node` ? ["v18.20.0", "v22.14.0", "v20.11.1", "v22.9.0"] : []),
    );
    const parts = enriched.split(delimiter);
    expect(parts).toEqual([
      "/usr/bin",
      "/usr/local/bin",
      "/opt/homebrew/bin",
      `${home}/.local/bin`,
      `${home}/.grok/bin`,
      `${home}/.nvm/versions/node/v22.14.0/bin`,
      `${home}/.nvm/current/bin`,
    ]);
  });

  test("a throwaway test world (TOOLROLL_PATH_AS_GIVEN=1) looks only on its PATH (#654)", () => {
    const enriched = enrichFirstRunPath({ PATH: "/world/bin:/world/tools", NVM_BIN: "/Users/sam/.nvm/versions/node/v22.14.0/bin", TOOLROLL_PATH_AS_GIVEN: "1" }, "/Users/sam", () => ["v22.14.0"]);
    expect(enriched.split(delimiter)).toEqual(["/world/bin", "/world/tools"]);
  });

  test("picks highest semver nvm directory when NVM_BIN is unset", () => {
    const home = "/Users/sam";
    const enriched = enrichFirstRunPath(
      { PATH: "/bin" },
      home,
      dir => (dir === `${home}/.nvm/versions/node` ? ["v18.0.0", "v24.2.0", "v22.12.0"] : []),
    );
    expect(enriched.split(delimiter)).toContain(`${home}/.nvm/versions/node/v24.2.0/bin`);
  });
});

describe("detectFirstRunAgents", () => {
  test("probes all 8 Tier-1 coding CLIs, classifies ready/needs-sign-in/not-installed, and picks deterministic default", async () => {
    const installed: Record<string, string> = {
      claude: "/opt/homebrew/bin/claude",
      codex: "/opt/homebrew/bin/codex",
      gemini: "/usr/local/bin/gemini",
      grok: "/Users/someone/.grok/bin/grok",
      copilot: "/opt/homebrew/bin/copilot",
    };
    const files = new Set<string>([
      "/Users/someone/.gemini/oauth_creds.json",
      "/Users/someone/.grok/auth.json",
    ]);
    const probe: FirstRunProbe = async file => {
      if (file === installed.claude) {
        return { ...OK_EXEC, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) };
      }
      if (file === installed.codex) {
        return { ...OK_EXEC, code: 1, stdout: "Not logged in\n" };
      }
      return { ...OK_EXEC, code: 1 };
    };

    const result = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin" },
      resolveBinary: binary => installed[binary] ?? null,
      filePresent: file => files.has(file),
      readDir: () => [],
      probe,
    });

    expect(result.agents.map(one => one.id)).toEqual([...FIRST_RUN_TIER1_IDS]);
    expect(result.agents.map(one => [one.id, one.status])).toEqual([
      ["claude", "ready"],
      ["codex", "needs-sign-in"],
      ["gemini", "ready"],
      ["grok", "ready"],
      ["copilot", "needs-sign-in"],
      ["kiro", "not-installed"],
      ["amp", "not-installed"],
      ["droid", "not-installed"],
    ]);

    expect(result.recommendedDefault).toBe("claude");
    expect(result.agents.find(one => one.id === "claude")?.recommended).toBe(true);
    expect(result.agents.filter(one => one.recommended)).toHaveLength(1);
    expect(result.readyAgents.map(one => one.id)).toEqual(["claude", "gemini", "grok"]);
    expect(result.readinessSummary).toBe("3 agents ready (Claude Code, Gemini CLI, Grok Build) — pick a repo to start.");

    const codex = result.agents.find(one => one.id === "codex")!;
    expect(codex.signInCommand).toBe("codex login");
    expect(codex.installCommand).toBeNull();

    const kiro = result.agents.find(one => one.id === "kiro")!;
    expect(kiro.binary).toBe("kiro-cli");
    expect(kiro.installCommand).toBe("curl -fsSL https://cli.kiro.dev/install | bash");
    expect(kiro.signInCommand).toBeNull();

    expect(bannedWordsIn(result.readinessSummary)).toEqual([]);
    expect(firstHourWordsIn(result.readinessSummary)).toEqual([]);
  });

  test("falls through priority order deterministically: codex -> gemini -> grok -> copilot -> kiro -> amp -> droid", async () => {
    const installed: Record<string, string> = {
      "kiro-cli": "/Users/someone/.local/bin/kiro-cli",
      amp: "/usr/local/bin/amp",
      droid: "/usr/local/bin/droid",
    };
    const result = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin", AMP_API_KEY: "amp-test", FACTORY_API_KEY: "fac-test" },
      resolveBinary: binary => installed[binary] ?? null,
      filePresent: () => false,
      readDir: () => [],
      probe: async () => ({ ...OK_EXEC, code: 1 }),
    });

    expect(result.recommendedDefault).toBe("amp");
    expect(result.readyAgents.map(one => one.id)).toEqual(["amp", "droid"]);
    expect(result.agents.find(one => one.id === "kiro")?.status).toBe("needs-sign-in");
    expect(result.agents.find(one => one.id === "kiro")?.signInCommand).toBe("kiro-cli login");
    expect(result.readinessSummary).toBe("2 agents ready (Amp, Factory Droid) — pick a repo to start.");
  });

  test("runs probes in parallel and bounds hung probes cleanly by timeoutMs", async () => {
    const startedAt: number[] = [];
    const probe: FirstRunProbe = async file => {
      startedAt.push(Date.now());
      if (file.endsWith("/claude")) {
        // Simulates a hung CLI / network stall.
        return await new Promise<typeof OK_EXEC>(() => {});
      }
      return { ...OK_EXEC, stdout: "Logged in using ChatGPT\n" };
    };

    const t0 = Date.now();
    const result = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin" },
      timeoutMs: 80,
      resolveBinary: binary => (binary === "claude" || binary === "codex" ? `/opt/homebrew/bin/${binary}` : null),
      filePresent: () => false,
      readDir: () => [],
      probe,
    });
    const elapsed = Date.now() - t0;

    expect(startedAt).toHaveLength(2);
    expect(elapsed).toBeLessThan(600);
    expect(result.agents.find(one => one.id === "claude")?.status).toBe("needs-sign-in");
    expect(result.agents.find(one => one.id === "codex")?.status).toBe("ready");
    expect(result.recommendedDefault).toBe("codex");
    expect(result.readinessSummary).toBe("1 agent ready (Codex) — pick a repo to start.");
  });

  test("recognizes API keys without invoking slow CLI probes", async () => {
    const probe = vi.fn<FirstRunProbe>(async () => ({ ...OK_EXEC, code: 1 }));
    const result = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "test-key", OPENAI_API_KEY: "test-key", GEMINI_API_KEY: "test-key" },
      resolveBinary: binary => (["claude", "codex", "gemini"].includes(binary) ? `/opt/homebrew/bin/${binary}` : null),
      filePresent: () => false,
      readDir: () => [],
      probe,
    });

    expect(probe).not.toHaveBeenCalled();
    expect(result.readyAgents.map(one => one.id)).toEqual(["claude", "codex", "gemini"]);
    expect(result.recommendedDefault).toBe("claude");
  });

  test("produces plain-English summary with zero banned words when signed-out or none installed", async () => {
    const installedOnly = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin" },
      resolveBinary: binary => (binary === "codex" ? "/opt/homebrew/bin/codex" : null),
      filePresent: () => false,
      readDir: () => [],
      probe: async () => ({ ...OK_EXEC, code: 1, stdout: "Not logged in\n" }),
    });
    expect(installedOnly.recommendedDefault).toBeNull();
    expect(installedOnly.readinessSummary).toBe("Codex is installed — run `codex login` to start.");
    expect(bannedWordsIn(installedOnly.readinessSummary)).toEqual([]);
    expect(firstHourWordsIn(installedOnly.readinessSummary)).toEqual([]);

    const none = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin" },
      resolveBinary: () => null,
      filePresent: () => false,
      readDir: () => [],
      probe: async () => ({ ...OK_EXEC, code: 1 }),
    });
    expect(none.recommendedDefault).toBeNull();
    expect(none.readinessSummary).toContain("npm install -g @anthropic-ai/claude-code && claude auth login");
    expect(bannedWordsIn(none.readinessSummary)).toEqual([]);
    expect(firstHourWordsIn(none.readinessSummary)).toEqual([]);

    const summaryDirect = buildReadinessSummary(none.agents);
    expect(summaryDirect).toBe(none.readinessSummary);
  });

  test("formats crisp CLI detected-agents table", async () => {
    const result = await detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" },
      resolveBinary: binary => (binary === "claude" || binary === "codex" ? `/opt/homebrew/bin/${binary}` : null),
      filePresent: () => false,
      readDir: () => [],
      probe: async () => ({ ...OK_EXEC, code: 1, stdout: "Not logged in\n" }),
    });
    const table = formatFirstRunAgentsTable(result);
    expect(table[0]).toBe("Agents: 1 agent ready (Claude Code) — pick a repo to start.");
    expect(table[1]).toBe("  ✓ Claude Code (ready, default)");
    expect(table[2]).toBe("  ○ Codex (run: codex login)");
    expect(table[3]).toContain("Not installed: Gemini CLI");
  });

  test("autoSelectFirstRunDefault selects recommended default once and never overwrites user choices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-first-run-detect-"));
    try {
      const store = openStore(join(dir, "orders.db"));
      try {
        const detection = await detectFirstRunAgents({
          home: dir,
          env: { PATH: "/usr/bin", OPENAI_API_KEY: "k" },
          resolveBinary: binary => (binary === "codex" ? "/opt/homebrew/bin/codex" : null),
          filePresent: () => false,
          readDir: () => [],
          probe: async () => ({ ...OK_EXEC, code: 1 }),
        });

        const first = autoSelectFirstRunDefault(store, detection, new Date("2026-12-01T12:00:00Z"));
        expect(first).toEqual({ selected: "codex", applied: true });
        expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("codex");

        // Second call with Claude ready must NOT overwrite already-chosen routing.
        const claudeDetection = await detectFirstRunAgents({
          home: dir,
          env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" },
          resolveBinary: binary => (binary === "claude" ? "/opt/homebrew/bin/claude" : null),
          filePresent: () => false,
          readDir: () => [],
          probe: async () => ({ ...OK_EXEC, code: 1 }),
        });
        const second = autoSelectFirstRunDefault(store, claudeDetection, new Date("2026-12-01T12:01:00Z"));
        expect(second).toEqual({ selected: "claude", applied: false });
        expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("codex");
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("c2: every one of the 8 CLIs is auto-routed through the detected door; an ACP agent only onto a model it offered at a passing check", async () => {
    const { ALL_SLOTS, checkScope, GEMINI_NEON, rowAt, slotKey } = await import("./model-choices.js");
    const { INSTALLATION_SCOPE } = await import("./agentconfig.js");
    const at = new Date("2026-12-06T10:00:00Z");
    const recommending = (pick: (typeof FIRST_RUN_TIER1_IDS)[number]) => ({ recommendedDefault: pick } as Parameters<typeof autoSelectFirstRunDefault>[1]);
    const withStore = (body: (store: ReturnType<typeof openStore>) => void) => {
      const dir = mkdtempSync(join(tmpdir(), "so-first-run-fill-"));
      const store = openStore(join(dir, "orders.db"));
      try { body(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
    };
    const rows = (store: ReturnType<typeof openStore>) => Object.fromEntries(ALL_SLOTS.map(slot => [slotKey(slot), rowAt(store, INSTALLATION_SCOPE, slot)]));
    const ledgered = (store: ReturnType<typeof openStore>) => store.actionLedger({ repos: null, instance: true, limit: 100 })
      .filter(one => /agent for .* changed/.test(one.action) && one.actor === "toolroll" && (one.detail ?? "").includes("found signed in on this computer"));

    // Gemini CLI the only ready agent: plans and builds on an exact Gemini model, no reviewer row (it follows the planner).
    withStore(store => {
      const detection = { ...recommending("gemini"), agents: [], readyAgents: [] } as unknown as Parameters<typeof autoSelectFirstRunDefault>[1];
      expect(autoSelectFirstRunDefault(store, detection, at, () => null)).toEqual({ selected: "gemini", applied: true });
      expect(rows(store)).toMatchObject({ plan: { provider: "gemini", model: GEMINI_NEON }, build: { provider: "gemini", model: GEMINI_NEON },
        "build-light": { provider: "gemini", model: GEMINI_NEON }, "build-strong": { provider: "gemini", model: GEMINI_NEON }, review: null, "review-strong": null, repair: null });
      expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("gemini");
      expect(ledgered(store).length).toBe(5);
      expect(checkScope(store, null)).toEqual({ kind: "ok" });
      // Never overwritten: a later detection of Claude Code changes nothing.
      expect(autoSelectFirstRunDefault(store, recommending("claude"), at, () => null)).toEqual({ selected: "claude", applied: false });
      expect(rows(store)["build"]).toEqual({ provider: "gemini", model: GEMINI_NEON });
    });
    // The console's sign-in check (serve.ts) picks Gemini CLI when it is the only one signed in, Claude Code when it is.
    const { detectedFillPick } = await import("./first-run-detect.js");
    const seen = (id: string, state: "signed-in" | "signed-out" | "unknown" | "not-installed") => ({ id, name: id, state, how: null, signIn: null, ready: false, next: null }) as never;
    expect(detectedFillPick({ firstTask: null, agents: [seen("claude", "not-installed"), seen("codex", "signed-out"), seen("gemini", "signed-in")] })).toBe("gemini");
    expect(detectedFillPick({ firstTask: "claude", agents: [seen("claude", "signed-in"), seen("gemini", "signed-in")] })).toBe("claude");
    expect(detectedFillPick({ firstTask: null, agents: [seen("gemini", "signed-out"), seen("grok", "signed-out")] })).toBeNull();
    // An existing choice is never overwritten.
    withStore(store => {
      store.setPhaseConfig(INSTALLATION_SCOPE, "build", "claude", "claude-sonnet-5-5", "alex", at);
      const before = rows(store);
      expect(autoSelectFirstRunDefault(store, recommending("gemini"), at, () => null)).toEqual({ selected: "gemini", applied: false });
      expect(rows(store)).toEqual(before);
      expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBeNull();
    });
    for (const acp of ["grok", "copilot", "kiro", "amp", "droid"] as const) {
      // No passing check (nothing offered): nothing written, no fact.
      withStore(store => {
        expect(autoSelectFirstRunDefault(store, recommending(acp), at, () => null)).toEqual({ selected: acp, applied: false });
        expect(Object.values(rows(store)).every(one => one === null)).toBe(true);
        expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBeNull();
      });
      // A passing check offered models: the builder tiers use the first exact one it offered, for that agent only.
      withStore(store => {
        const offered = (provider: string) => provider === acp ? ["offered-model-1", "offered-model-2"] : null;
        expect(autoSelectFirstRunDefault(store, recommending(acp), at, offered)).toEqual({ selected: acp, applied: true });
        const now = rows(store);
        for (const key of ["build-light", "build", "build-strong"]) expect(now[key], `${acp} ${key}`).toEqual({ provider: acp, model: "offered-model-1" });
        for (const key of ["plan", "plan-strong", "review", "review-strong", "repair", "repair-strong"]) expect(now[key], `${acp} ${key}`).toBeNull();
        expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe(acp);
      });
    }
  });

  test("c2 (finding 109): Grok installed but unverified and Copilot passed with an offered model routes Copilot, once, through both doors", async () => {
    const { ALL_SLOTS, rowAt } = await import("./model-choices.js");
    const { INSTALLATION_SCOPE } = await import("./agentconfig.js");
    const { detectedFillPicks, fillFirstDetected } = await import("./first-run-detect.js");
    const at = new Date("2026-12-06T10:00:00Z");
    const offered = (provider: string) => provider === "copilot" ? ["copilot-model-1"] : null;
    const withStore = (body: (store: ReturnType<typeof openStore>) => void) => {
      const dir = mkdtempSync(join(tmpdir(), "so-first-run-picks-"));
      const store = openStore(join(dir, "orders.db"));
      try { body(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
    };
    const routed = (store: ReturnType<typeof openStore>) => ALL_SLOTS.map(slot => rowAt(store, INSTALLATION_SCOPE, slot)).filter(one => one !== null);
    const ledgered = (store: ReturnType<typeof openStore>) => store.actionLedger({ repos: null, instance: true, limit: 100 })
      .filter(one => /agent for .* changed/.test(one.action) && one.actor === "toolroll");
    const expectCopilotOnly = (store: ReturnType<typeof openStore>) => {
      expect(routed(store).length).toBeGreaterThan(0);
      expect(routed(store).every(one => one!.provider === "copilot" && one!.model === "copilot-model-1")).toBe(true);
      expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("copilot");
      expect(ledgered(store).length).toBe(routed(store).length + 1);
      expect(ledgered(store).some(one => /grok/i.test(`${one.action} ${one.detail}`))).toBe(false);
    };

    // The console's sign-in check (serve.ts): Grok comes first, Copilot is still tried after Grok's refusal.
    const seen = (id: string, state: "signed-in" | "signed-out" | "unknown" | "not-installed") => ({ id, name: id, state, how: null, signIn: null, ready: false, next: null }) as never;
    const picks = detectedFillPicks({ firstTask: null, agents: [seen("claude", "not-installed"), seen("grok", "unknown"), seen("copilot", "unknown")] });
    expect(picks).toEqual(["grok", "copilot"]);
    withStore(store => {
      expect(fillFirstDetected(store, picks, at, offered)).toEqual({ selected: "copilot", applied: true });
      expectCopilotOnly(store);
      // Models now chosen: a later pass stops at the first refusal and writes nothing more.
      const before = ledgered(store).length;
      expect(fillFirstDetected(store, ["gemini", "copilot"], at, offered)).toEqual({ selected: "gemini", applied: false });
      expect(ledgered(store).length).toBe(before);
    });
    // The first-run CLI's auto-select: Grok recommended (first ready), Copilot ready too.
    withStore(store => {
      const detection = { recommendedDefault: "grok", agents: [{ id: "grok", status: "ready" }, { id: "copilot", status: "ready" }] } as unknown as Parameters<typeof autoSelectFirstRunDefault>[1];
      expect(autoSelectFirstRunDefault(store, detection, at, offered)).toEqual({ selected: "copilot", applied: true });
      expectCopilotOnly(store);
    });
    // Neither offered a model: nothing is written.
    withStore(store => {
      expect(fillFirstDetected(store, picks, at, () => null)).toEqual({ selected: "copilot", applied: false });
      expect(routed(store)).toEqual([]);
      expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBeNull();
    });
    // A check that picked an agent outside the 8 is left to stand.
    expect(detectedFillPicks({ firstTask: "ollama" as never, agents: [seen("gemini", "signed-in")] })).toEqual([]);
  });

  test("browserFirstRunAgentsFromCache derives readiness summary without running probes", () => {
    const fromCache = browserFirstRunAgentsFromCache(
      {
        agents: [
          { id: "claude", name: "Claude Code", state: "signed-in", how: "Claude account", signIn: null, ready: true, next: null },
          { id: "codex", name: "Codex", state: "signed-out", how: null, signIn: "codex login", ready: false, next: null },
          { id: "gemini", name: "Gemini CLI", state: "signed-in", how: "Google account", signIn: null, ready: false, next: null },
        ],
        firstTask: "claude",
        routed: null,
        checkedAt: "2026-12-01T12:00:00Z",
        tookMs: 5,
      },
      null,
    );
    expect(fromCache).not.toBeNull();
    expect(fromCache!.recommendedDefault).toBe("claude");
    expect(fromCache!.summary).toBe("2 agents ready (Claude Code, Gemini CLI) — pick a repo to start.");
    expect(fromCache!.agents.find(one => one.id === "codex")).toMatchObject({
      status: "needs-sign-in",
      command: "codex login",
      recommended: false,
    });
  });

  test("which ready agents mark the agent step done, and when Chat says the lead needs Claude Code or Codex", () => {
    const detection = (...ready: Array<[string, "signed-in" | "unknown" | "signed-out", boolean]>) => ({
      agents: ready.map(([id, state, ok]) => ({ id, name: id, state, how: null, signIn: id, ready: ok, next: null })),
      firstTask: null, routed: null, checkedAt: "2026-12-01T12:00:00Z", tookMs: 5,
    }) as unknown as Parameters<typeof browserFirstRunAgentsFromCache>[0];
    const cases: Array<[string, Parameters<typeof detection>, boolean, string | null]> = [
      ["nothing detected", [], false, null],
      ["Gemini signed in only", [["gemini", "signed-in", true]], true, LEAD_NEEDS_NOTE],
      ["checked Copilot only", [["copilot", "unknown", true]], true, LEAD_NEEDS_NOTE],
      ["Copilot signed out only", [["copilot", "signed-out", false]], false, null],
      ["Claude Code signed in", [["claude", "signed-in", true]], true, null],
      ["Codex and Gemini signed in", [["codex", "signed-in", true], ["gemini", "signed-in", true]], true, null],
    ];
    for (const [name, found, signedIn, leadNote] of cases) {
      expect(firstRunAgentDecision(browserFirstRunAgentsFromCache(detection(...found), null)), name).toEqual({ signedIn, leadNote });
    }
  });

  test("numbered fixes come from cached detection with no probe; a ready agent has none", () => {
    const store = openStore(":memory:");
    try {
      const agents = [
        { id: "gemini", name: "Gemini", state: "signed-in", how: "Google account", signIn: "gemini", ready: true, next: null },
        { id: "copilot", name: "GitHub Copilot", state: "signed-out", how: null, signIn: "copilot", ready: false, next: null },
      ] as unknown as Parameters<typeof cachedReadinessFixes>[0];
      const fixes = cachedReadinessFixes(agents, { store, home: "/nonexistent-home", env: { PATH: "/nonexistent-bin" } });
      expect(fixes.has("copilot")).toBe(true);
      expect(fixes.get("copilot")!.length).toBeGreaterThan(0);
      const row = browserFirstRunAgentsFromCache({ agents, firstTask: null, routed: null, checkedAt: "2026-12-01T12:00:00Z", tookMs: 5 } as never, null, fixes)!.agents;
      expect(row.find(one => one.id === "copilot")!.fixes).toEqual(fixes.get("copilot"));
      expect(row.find(one => one.id === "gemini")!.fixes).toBeUndefined();
    } finally { store.close(); }
  });

  test("a checked agent whose state stays unknown is ready, with no fix; a signed-out Copilot's fix is the plain command", () => {
    const agents = (copilot: { state: "unknown" | "signed-out"; ready: boolean }) => browserFirstRunAgentsFromCache(
      { agents: [{ id: "copilot", name: "GitHub Copilot", state: copilot.state, how: null, signIn: "copilot", ready: copilot.ready, next: null }], firstTask: null, routed: null, checkedAt: "2026-12-01T12:00:00Z", tookMs: 5 }, null)!.agents.find(one => one.id === "copilot")!;
    expect(agents({ state: "unknown", ready: true })).toMatchObject({ ready: true, status: "ready", command: null });
    // The summary, recommendation and agent step read the same answer as the row.
    const whole = browserFirstRunAgentsFromCache({ agents: [{ id: "copilot", name: "GitHub Copilot", state: "unknown", how: null, signIn: "copilot", ready: true, next: null }], firstTask: "copilot", routed: null, checkedAt: "2026-12-01T12:00:00Z", tookMs: 5 }, null)!;
    expect(whole.recommendedDefault).toBe("copilot");
    expect(whole.summary).toContain("GitHub Copilot");
    const out = agents({ state: "signed-out", ready: false });
    expect(out).toMatchObject({ ready: false, command: "copilot" });
    expect(out.words).toContain("/login");
  });

  test("discovers binaries installed in ~/.grok/bin on real filesystem", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-grok-bin-"));
    try {
      const grokBin = join(dir, ".grok", "bin");
      mkdirSync(grokBin, { recursive: true });
      const grokExe = join(grokBin, "grok");
      writeFileSync(grokExe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(dir, ".grok", "auth.json"), '{"loggedIn":true}\n');

      const result = await detectFirstRunAgents({
        home: dir,
        env: { PATH: "/usr/bin" },
        probe: async () => ({ ...OK_EXEC, code: 1 }),
      });
      const grok = result.agents.find(one => one.id === "grok")!;
      expect(grok.status).toBe("ready");
      expect(grok.executablePath).toContain("grok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
