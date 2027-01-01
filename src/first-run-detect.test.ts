import { describe, expect, onTestFinished, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  autoSelectFirstRunDefault,
  browserFirstRunAgentsFromCache,
  buildReadinessSummary,
  readinessSnapshot,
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const started: string[] = [];
    const probe: FirstRunProbe = async file => {
      started.push(file);
      if (file.endsWith("/claude")) {
        // Simulates a hung CLI / network stall.
        return await new Promise<typeof OK_EXEC>(() => {});
      }
      return { ...OK_EXEC, stdout: "Logged in using ChatGPT\n" };
    };

    let answered = false;
    const looking = detectFirstRunAgents({
      home: "/Users/someone",
      env: { PATH: "/usr/bin" },
      timeoutMs: 80,
      resolveBinary: binary => (binary === "claude" || binary === "codex" ? `/opt/homebrew/bin/${binary}` : null),
      filePresent: () => false,
      readDir: () => [],
      probe,
    });
    void looking.then(() => { answered = true; });
    await vi.advanceTimersByTimeAsync(79);
    // Claude never answers, and Codex was asked without waiting for it.
    expect(started).toEqual(["/opt/homebrew/bin/claude", "/opt/homebrew/bin/codex"]);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toBe(true);
    const result = await looking;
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
      expect(rows(store)).toMatchObject({ plan: { provider: "gemini", model: GEMINI_NEON }, build: { provider: "antigravity", model: GEMINI_NEON },
        "build-light": { provider: "antigravity", model: GEMINI_NEON }, "build-strong": { provider: "antigravity", model: GEMINI_NEON }, review: null, "review-strong": null, repair: null });
      expect(store.installationFact(FIRST_TASK_AGENT_FACT)).toBe("gemini");
      expect(ledgered(store).length).toBe(5);
      expect(checkScope(store, null)).toEqual({ kind: "ok" });
      // Never overwritten: a later detection of Claude Code changes nothing.
      expect(autoSelectFirstRunDefault(store, recommending("claude"), at, () => null)).toEqual({ selected: "claude", applied: false });
      expect(rows(store)["build"]).toEqual({ provider: "antigravity", model: GEMINI_NEON, effort: null });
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
        for (const key of ["build-light", "build", "build-strong"]) expect(now[key], `${acp} ${key}`).toEqual({ provider: acp, model: "offered-model-1", effort: null });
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
      expect(ledgered(store).length).toBe(routed(store).length);
      expect(ledgered(store).every(one => one.detail?.includes("found signed in on this computer"))).toBe(true);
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

  test("the agent step and Lead note follow real readiness: which agents are build-ready here", () => {
    const home = mkdtempSync(join(tmpdir(), "so-readiness-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const name of ["claude", "gemini", "grok"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const store = openStore(":memory:");
    try {
      const agent = (id: string, state: string, how: string | null) => ({ id, name: id, state, how, signIn: id, ready: state === "signed-in", next: null }) as never;
      const decide = (...agents: unknown[]) => firstRunAgentDecision(readinessSnapshot(agents as never, { store, home, env: { PATH: bin } }));
      expect(decide()).toEqual({ signedIn: false, leadNote: null });
      expect(decide(agent("claude", "signed-in", "Claude account"))).toEqual({ signedIn: true, leadNote: null });
      expect(decide(agent("gemini", "signed-in", "Google account"))).toEqual({ signedIn: true, leadNote: LEAD_NEEDS_NOTE });
      expect(decide(agent("gemini", "signed-in", "Google account"), agent("claude", "signed-in", "Claude account"))).toEqual({ signedIn: true, leadNote: null });
      expect(decide(agent("claude", "signed-out", null))).toEqual({ signedIn: false, leadNote: null });
      expect(decide(agent("copilot", "signed-out", null))).toEqual({ signedIn: false, leadNote: null });
      // Not installed anywhere: not ready, with an install fix.
      const missing = readinessSnapshot([agent("codex", "not-installed", null)], { store, home, env: { PATH: bin } });
      expect(missing[0]).toMatchObject({ id: "codex", ready: false });
      expect(missing[0]!.fixes.length).toBeGreaterThan(0);
    } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
  });

  test("rows, recommendation, summary and the step give one answer from the readiness snapshot", () => {
    const home = mkdtempSync(join(tmpdir(), "so-readiness-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const name of ["gemini", "grok"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const store = openStore(":memory:");
    try {
      const make = (id: string, state: string, how: string | null, ready: boolean) => ({ id, name: id, state, how, signIn: id, ready, next: null });
      const render = (agents: ReturnType<typeof make>[], env: NodeJS.ProcessEnv) => {
        const detection = { agents, firstTask: null, routed: null, checkedAt: "2026-12-01T12:00:00Z", tookMs: 5 } as never;
        const readiness = readinessSnapshot(agents as never, { store, home, env });
        const rows = browserFirstRunAgentsFromCache(detection, null, readiness)!;
        return { rows, step: firstRunAgentDecision(readiness).signedIn };
      };
      // Gemini with only GOOGLE_API_KEY, and signed-in unchecked Grok: the detection says ready, readiness says no.
      for (const [id, how] of [["gemini", "API key"], ["grok", "Grok account"]] as const) {
        const out = render([make(id, "signed-in", how, true)], { PATH: bin, GOOGLE_API_KEY: "x" });
        const row = out.rows.agents.find(one => one.id === id)!;
        expect({ id, step: out.step, row: row.status, ready: row.ready, recommended: out.rows.recommendedDefault }).toEqual({ id, step: false, row: "needs-sign-in", ready: false, recommended: null });
        expect(row.fixes?.length ?? 0).toBeGreaterThan(0);
      }
      // A signed-in Gemini on its account: ready everywhere.
      const good = render([make("gemini", "signed-in", "Google account", true)], { PATH: bin });
      expect({ step: good.step, row: good.rows.agents.find(one => one.id === "gemini")!.status, recommended: good.rows.recommendedDefault }).toEqual({ step: true, row: "ready", recommended: "gemini" });
    } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
  });

  test("with no readiness snapshot (a failed or missing detection) the step is not done", () => {
    expect(firstRunAgentDecision(null)).toEqual({ signedIn: false, leadNote: null });
    expect(browserFirstRunAgentsFromCache(null, null, null)).toBeNull();
  });

  test("a page reads only the stored snapshot: the rows and fixes do not change when the files they came from go away", () => {
    const home = mkdtempSync(join(tmpdir(), "so-readiness-"));
    const store = openStore(":memory:");
    try {
      const agents = [{ id: "gemini", name: "Gemini", state: "signed-out", how: null, signIn: "gemini", ready: false, next: null }] as never;
      const detection = { agents, firstTask: null, routed: null, checkedAt: "2026-12-01T12:00:00Z", tookMs: 5 } as never;
      const snapshot = readinessSnapshot(agents, { store, home, env: { PATH: join(home, "none") } });
      rmSync(home, { recursive: true, force: true });
      const first = browserFirstRunAgentsFromCache(detection, null, snapshot)!;
      const second = browserFirstRunAgentsFromCache(detection, null, snapshot)!;
      expect(second).toEqual(first);
      expect(first.agents.find(one => one.id === "gemini")!.fixes).toEqual(snapshot.find(one => one.id === "gemini")!.fixes);
      expect(first.agents.find(one => one.id === "gemini")!.fixes!.length).toBeGreaterThan(0);
      expect(first.agents.find(one => one.id === "claude")!.fixes).toBeUndefined();
    } finally { store.close(); rmSync(home, { recursive: true, force: true }); }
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
