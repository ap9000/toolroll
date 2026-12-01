import { describe, expect, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  autoSelectFirstRunDefault,
  browserFirstRunAgentsFromCache,
  buildReadinessSummary,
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
